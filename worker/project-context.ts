import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";

/**
 * P3 planner/implementer context package: deterministic, read-only summary
 * of a worktree. Designed for prompt injection to reduce repeated codebase
 * exploration. Output is capped (default 10k chars), ordered stably, omits
 * secret material, and can be cached by git HEAD SHA under data/context/.
 */

export const DEFAULT_CONTEXT_MAX_CHARS = 10_000;

const MAX_FILE_BYTES = 64 * 1024;
const MAX_WALK_FILES = 2500;
const MAX_WALK_DEPTH = 10;
const MAX_DOC_CHARS = 750;
const MAX_DOCS = 4;
const MAX_ROUTES = 80;
const MAX_COMPONENTS = 80;
const MAX_API_ROUTES = 80;

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "data",
  ".next",
  "dist",
  "build",
  "out",
  "coverage",
  ".turbo",
  ".cache",
  ".vercel",
  ".opencode",
  "vendor",
  "graphify-out",
  ".superpowers",
  ".idea",
  ".vscode",
  "target",
  ".yarn",
  ".pnpm-store",
  "__pycache__",
  ".venv",
  "venv",
]);

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

const PROTECTED_PATHS = [
  "Makefile",
  ".github/",
  "deploy/",
  "scripts/",
  "next.config.*",
  ".opencode/",
  "landed files under backend/migrations/ (new migration files are append-only)",
];

export interface ProjectContextOptions {
  /** Max returned characters (default 10000). */
  maxChars?: number;
  /** Cache by git HEAD SHA under cacheDir (default true; skipped for non-git dirs). */
  cache?: boolean;
  /** Default: <BUILDER_DATA_DIR or ./data>/context */
  cacheDir?: string;
}

export interface ProjectContextPaths {
  projectRoots: string[];
  topLevel: string[];
  routes: string[];
  pageFiles: string[];
  apiRoutes: string[];
  apiFiles: string[];
  componentFiles: string[];
  storeFiles: string[];
  hookFiles: string[];
  contextFiles: string[];
  docFiles: string[];
  sensitiveFiles: string[];
  protectedPaths: string[];
}

interface WalkedFile {
  rel: string;
  abs: string;
  name: string;
}

interface PackageInfo {
  dir: string;
  scope: string;
  name: string | null;
  scripts: Record<string, string>;
  deps: Record<string, string>;
  packageManager: string;
}

interface GoModInfo {
  dir: string;
  scope: string;
  module: string | null;
  goVersion: string | null;
  deps: string[];
}

interface EndpointEntry {
  methods: string[];
  path: string;
  file: string;
}

interface PageRouteEntry {
  route: string;
  file: string;
}

interface ComponentEntry {
  file: string;
  names: string[];
}

interface DocEntry {
  file: string;
  text: string;
}

interface TestCommand {
  scope: string;
  command: string;
  detail?: string;
}

interface ProjectAnalysis {
  root: string;
  projectName: string | null;
  projectRoots: string[];
  topLevel: string[];
  sensitiveFiles: string[];
  packages: PackageInfo[];
  goMods: GoModInfo[];
  pageRoutes: PageRouteEntry[];
  apiRoutes: EndpointEntry[];
  components: ComponentEntry[];
  stores: string[];
  hooks: string[];
  contextFiles: string[];
  fetchFiles: string[];
  queryFiles: string[];
  stateImportFiles: string[];
  dataFiles: string[];
  docs: DocEntry[];
  testCommands: TestCommand[];
  packageManager: string | null;
}

// ---------------------------------------------------------------------------
// Filesystem helpers (read-only; symlinks and secret files are skipped)
// ---------------------------------------------------------------------------

function toPosix(p: string): string {
  return p.split("\\").join("/");
}

function isFileNoSymlink(abs: string): boolean {
  try {
    const st = lstatSync(abs);
    return st.isFile();
  } catch {
    return false;
  }
}

function isDirNoSymlink(abs: string): boolean {
  try {
    const st = lstatSync(abs);
    return st.isDirectory();
  } catch {
    return false;
  }
}

function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === ".env" || lower.startsWith(".env.")) return true;
  if (lower === ".envrc" || lower === ".npmrc" || lower === ".netrc" || lower === ".git-credentials") return true;
  if (lower === "auth.json" || lower === "credentials.json" || lower.startsWith("credentials.")) return true;
  if (lower === "secrets.json" || lower === "secrets.yaml" || lower === "secrets.yml" || lower.endsWith(".secret")) return true;
  if (/\.(pem|key|p12|pfx|jks|keystore)$/.test(lower)) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(lower)) return true;
  if (lower.endsWith(".private")) return true;
  return false;
}

function isTestOrStoryFile(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    /\.(test|spec)\.[^.]+$/.test(lower) ||
    /\.(stories|story)\.[^.]+$/.test(lower) ||
    lower.endsWith(".d.ts")
  );
}

function readText(abs: string, maxBytes = MAX_FILE_BYTES): string | null {
  if (!isFileNoSymlink(abs)) return null;
  try {
    const buf = readFileSync(abs);
    if (buf.length > maxBytes) return buf.subarray(0, maxBytes).toString("utf8");
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function walkFiles(
  root: string,
  startAbs: string,
  opts: { maxDepth?: number; maxFiles?: number } = {}
): WalkedFile[] {
  const maxDepth = opts.maxDepth ?? MAX_WALK_DEPTH;
  const maxFiles = opts.maxFiles ?? MAX_WALK_FILES;
  const out: WalkedFile[] = [];
  let visitedDirs = 0;

  const visit = (dirAbs: string, depth: number): void => {
    if (out.length >= maxFiles || visitedDirs > 4000) return;
    visitedDirs += 1;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      if (ent.isSymbolicLink()) continue;
      const abs = join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        if (depth < maxDepth) visit(abs, depth + 1);
      } else if (ent.isFile()) {
        if (isSecretFileName(ent.name)) continue;
        out.push({ rel: toPosix(relative(root, abs)), abs, name: ent.name });
      }
    }
  };

  visit(startAbs, 0);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function listTopLevel(root: string): { entries: string[]; total: number; dirs: string[] } {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { entries: [], total: 0, dirs: [] };
  }
  const visible: { name: string; isDir: boolean }[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    if (isSecretFileName(ent.name)) continue;
    if (ent.isDirectory()) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      visible.push({ name: `${ent.name}/`, isDir: true });
    } else if (ent.isFile()) {
      if (ent.name === ".git") continue;
      visible.push({ name: ent.name, isDir: false });
    }
  }
  visible.sort((a, b) => a.name.localeCompare(b.name));
  return {
    entries: visible.slice(0, 40).map((v) => v.name),
    total: visible.length,
    dirs: visible.filter((v) => v.isDir).map((v) => v.name.replace(/\/$/, "")),
  };
}

function collectSensitiveFiles(root: string): string[] {
  const out = new Set<string>();
  const visit = (dirAbs: string, depth: number): void => {
    if (depth > 2) return;
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const abs = join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) continue;
        if (depth < 2) visit(abs, depth + 1);
      } else if (ent.isFile() && isSecretFileName(ent.name)) {
        out.add(toPosix(relative(root, abs)));
      }
    }
  };
  visit(root, 0);
  return [...out].sort((a, b) => a.localeCompare(b));
}

/** Resolve the git HEAD SHA, or null when the directory is not a git repo. */
export function projectContextGitSha(worktreePath: string): string | null {
  const root = resolve(worktreePath);
  if (!existsSync(join(root, ".git"))) return null;
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }).trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

function redactSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi, "Bearer [REDACTED]")
    .replace(
      /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s"'`,;]+)/gi,
      "$1=[REDACTED]"
    );
}

function sanitizeInline(text: string, limit = 160): string {
  const clean = redactSecrets(text).replace(/\s+/g, " ").trim();
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

// ---------------------------------------------------------------------------
// Stack discovery
// ---------------------------------------------------------------------------

function discoverProjectRoots(root: string): string[] {
  const found = new Set<string>();
  const check = (rel: string): void => {
    const abs = rel === "." ? root : join(root, rel);
    if (!isDirNoSymlink(abs)) return;
    const qualifies =
      isFileNoSymlink(join(abs, "package.json")) ||
      isFileNoSymlink(join(abs, "go.mod")) ||
      isFileNoSymlink(join(abs, "pyproject.toml")) ||
      isFileNoSymlink(join(abs, "requirements.txt")) ||
      isDirNoSymlink(join(abs, "app")) ||
      isDirNoSymlink(join(abs, "pages")) ||
      isDirNoSymlink(join(abs, "src", "app")) ||
      isDirNoSymlink(join(abs, "src", "pages"));
    if (qualifies) found.add(rel);
  };
  check(".");
  const top = listTopLevel(root).dirs;
  for (const d of top) {
    check(d);
    const dirAbs = join(root, d);
    let subs: string[] = [];
    try {
      subs = readdirSync(dirAbs, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !IGNORED_DIRS.has(e.name))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch {
      subs = [];
    }
    for (const sub of subs) check(`${d}/${sub}`);
  }
  const roots = [...found];
  roots.sort((a, b) => {
    if (a === ".") return -1;
    if (b === ".") return 1;
    return a.localeCompare(b);
  });
  return roots.length > 0 ? roots : ["."];
}

function scopeLabel(rel: string): string {
  return rel === "." ? "root" : rel;
}

function detectPackageManager(root: string, baseAbs: string): string {
  const candidates = [
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lockb", "bun"],
    ["bun.lock", "bun"],
    ["package-lock.json", "npm"],
  ] as const;
  for (const [file, pm] of candidates) {
    if (isFileNoSymlink(join(baseAbs, file)) || isFileNoSymlink(join(root, file))) return pm;
  }
  return "npm";
}

function objectStrings(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function readPackages(root: string, projectRoots: string[]): PackageInfo[] {
  const packages: PackageInfo[] = [];
  for (const rel of projectRoots) {
    const baseAbs = rel === "." ? root : join(root, rel);
    const pkgAbs = join(baseAbs, "package.json");
    if (!isFileNoSymlink(pkgAbs)) continue;
    const raw = readText(pkgAbs);
    if (!raw) continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      const json = JSON.parse(raw) as unknown;
      if (json && typeof json === "object" && !Array.isArray(json)) parsed = json as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      packages.push({
        dir: rel,
        scope: scopeLabel(rel),
        name: null,
        scripts: {},
        deps: {},
        packageManager: detectPackageManager(root, baseAbs),
      });
      continue;
    }
    const deps: Record<string, string> = {};
    for (const key of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      for (const [name, version] of Object.entries(objectStrings(parsed[key]))) {
        deps[name] = version;
      }
    }
    packages.push({
      dir: rel,
      scope: scopeLabel(rel),
      name: typeof parsed.name === "string" ? parsed.name : null,
      scripts: objectStrings(parsed.scripts),
      deps,
      packageManager: detectPackageManager(root, baseAbs),
    });
  }
  return packages;
}

function parseGoMod(content: string): { module: string | null; goVersion: string | null; deps: string[] } {
  let module: string | null = null;
  let goVersion: string | null = null;
  const deps: string[] = [];
  let inRequire = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    if (inRequire) {
      if (line === ")") {
        inRequire = false;
        continue;
      }
      const parts = line.split(/\s+/);
      if (parts[0]) deps.push(parts[0]);
      continue;
    }
    const modMatch = /^module\s+(\S+)/.exec(line);
    if (modMatch) {
      module = modMatch[1];
      continue;
    }
    const goMatch = /^go\s+(\S+)/.exec(line);
    if (goMatch) {
      goVersion = goMatch[1];
      continue;
    }
    if (/^require\s*\($/.test(line)) {
      inRequire = true;
      continue;
    }
    const reqMatch = /^require\s+(\S+)\s+\S+/.exec(line);
    if (reqMatch) deps.push(reqMatch[1]);
  }
  return { module, goVersion, deps: [...new Set(deps)].sort((a, b) => a.localeCompare(b)) };
}

function readGoMods(root: string, projectRoots: string[]): GoModInfo[] {
  const mods: GoModInfo[] = [];
  for (const rel of projectRoots) {
    const baseAbs = rel === "." ? root : join(root, rel);
    const modAbs = join(baseAbs, "go.mod");
    if (!isFileNoSymlink(modAbs)) continue;
    const raw = readText(modAbs);
    if (!raw) continue;
    const parsed = parseGoMod(raw);
    mods.push({ dir: rel, scope: scopeLabel(rel), ...parsed });
  }
  return mods;
}

const DEP_LABELS: Record<string, string> = {
  next: "Next.js",
  react: "React",
  vue: "Vue",
  nuxt: "Nuxt",
  svelte: "Svelte",
  "@sveltejs/kit": "SvelteKit",
  astro: "Astro",
  typescript: "TypeScript",
  vite: "Vite",
  express: "Express",
  fastify: "Fastify",
  hono: "Hono",
  zustand: "Zustand",
  redux: "Redux",
  "react-redux": "React-Redux",
  "@reduxjs/toolkit": "Redux Toolkit",
  "@tanstack/react-query": "TanStack Query",
  swr: "SWR",
  jotai: "Jotai",
  recoil: "Recoil",
  mobx: "MobX",
  valtio: "Valtio",
  "@prisma/client": "Prisma",
  "drizzle-orm": "Drizzle",
  mongoose: "Mongoose",
  pg: "PostgreSQL (pg)",
  "better-sqlite3": "SQLite",
  redis: "Redis",
  ioredis: "Redis",
  axios: "Axios",
  vitest: "Vitest",
  jest: "Jest",
  "@playwright/test": "Playwright",
  playwright: "Playwright",
  cypress: "Cypress",
  tailwindcss: "Tailwind CSS",
  "styled-components": "styled-components",
  "@emotion/react": "Emotion",
};

function packageLabels(root: string, pkg: PackageInfo): string[] {
  const labels: string[] = [];
  const deps = Object.keys(pkg.deps).sort((a, b) => a.localeCompare(b));
  for (const dep of deps) {
    const label = DEP_LABELS[dep];
    if (!label) continue;
    if (dep === "typescript") {
      labels.push("TypeScript");
      continue;
    }
    const rawVersion = pkg.deps[dep];
    const version = rawVersion.replace(/^[~^]/, "");
    labels.push(version && version !== "*" && version.length <= 20 ? `${label}@${version}` : label);
  }
  if (!labels.some((l) => l === "TypeScript" || l.startsWith("TypeScript@"))) {
    const baseAbs = pkg.dir === "." ? root : join(root, pkg.dir);
    if (isFileNoSymlink(join(baseAbs, "tsconfig.json"))) labels.push("TypeScript");
  }
  return [...new Set(labels)].sort((a, b) => a.localeCompare(b));
}

function goLabels(mod: GoModInfo): string[] {
  const labels = new Set<string>();
  const checks: [RegExp, string][] = [
    [/gin-gonic\/gin/i, "Gin"],
    [/labstack\/echo/i, "Echo"],
    [/gofiber\/fiber/i, "Fiber"],
    [/go-chi\/chi/i, "chi"],
    [/gorilla\/mux/i, "gorilla/mux"],
    [/jackc\/pgx/i, "pgx"],
    [/lib\/pq/i, "lib/pq"],
    [/gorm\.io\/gorm/i, "GORM"],
    [/redis\/go-redis/i, "Redis"],
    [/stretchr\/testify/i, "Testify"],
    [/spf13\/cobra/i, "Cobra"],
  ];
  for (const dep of mod.deps) {
    for (const [re, label] of checks) if (re.test(dep)) labels.add(label);
  }
  return [...labels].sort((a, b) => a.localeCompare(b));
}

function scanStackMarkerFiles(root: string): string[] {
  const markers: string[] = [];
  if (isFileNoSymlink(join(root, "Dockerfile"))) markers.push("Dockerfile");
  if (existsSync(join(root, "docker-compose.yml")) || existsSync(join(root, "docker-compose.yaml"))) {
    markers.push("docker-compose");
  }
  if (isFileNoSymlink(join(root, "Makefile")) || isFileNoSymlink(join(root, "makefile"))) markers.push("Makefile");
  if (isFileNoSymlink(join(root, "tsconfig.json"))) markers.push("tsconfig.json");
  return markers;
}

// ---------------------------------------------------------------------------
// Routes / pages / API contracts
// ---------------------------------------------------------------------------

function routePathFromSegments(segments: string[]): string {
  const filtered = segments.filter(
    (seg) =>
      seg.length > 0 &&
      !/^\(.*\)$/.test(seg) &&
      !seg.startsWith("@") &&
      !seg.startsWith("_")
  );
  return `/${filtered.join("/")}`;
}

function isPageFile(name: string): boolean {
  return /^page\.(tsx|ts|jsx|js|mdx)$/.test(name);
}

function isRouteFile(name: string): boolean {
  return /^route\.(tsx|ts|jsx|js)$/.test(name);
}

function extractHttpMethods(content: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g,
    /\.method\s*={2,3}\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']/g,
    /["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']\s*={2,3}\s*[^;\n]*\.method\b/g,
    /\bcase\s+["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']\s*:/g,
  ];
  for (const re of patterns) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      const m = match[1];
      if (m) found.add(m.toUpperCase());
    }
  }
  return HTTP_METHODS.filter((m) => found.has(m));
}

interface FrontendScan {
  pageRoutes: PageRouteEntry[];
  apiRoutes: EndpointEntry[];
  pageFiles: string[];
  apiFiles: string[];
}

function scanFrontendRoutes(root: string, projectRoots: string[]): FrontendScan {
  const pageRoutes: PageRouteEntry[] = [];
  const apiRoutes: EndpointEntry[] = [];
  const pageFiles = new Set<string>();
  const apiFiles = new Set<string>();
  const seenDirs = new Set<string>();

  for (const relRoot of projectRoots) {
    const baseAbs = relRoot === "." ? root : join(root, relRoot);
    const candidates: [string, "app" | "pages"][] = [
      [join(baseAbs, "app"), "app"],
      [join(baseAbs, "src", "app"), "app"],
      [join(baseAbs, "pages"), "pages"],
      [join(baseAbs, "src", "pages"), "pages"],
    ];
    for (const [dirAbs, kind] of candidates) {
      const dirRel = toPosix(relative(root, dirAbs));
      if (!isDirNoSymlink(dirAbs) || seenDirs.has(dirRel)) continue;
      seenDirs.add(dirRel);
      const files = walkFiles(root, dirAbs, { maxDepth: 6, maxFiles: 600 });
      for (const file of files) {
        const relToDir = toPosix(relative(dirAbs, file.abs));
        const segments = relToDir.split("/");
        const name = segments[segments.length - 1];
        if (isTestOrStoryFile(name)) continue;
        const dirSegments = segments.slice(0, -1);
        if (kind === "app") {
          if (isPageFile(name)) {
            pageFiles.add(file.rel);
            pageRoutes.push({ route: routePathFromSegments(dirSegments), file: file.rel });
          } else if (isRouteFile(name)) {
            apiFiles.add(file.rel);
            const content = readText(file.abs) ?? "";
            apiRoutes.push({
              methods: extractHttpMethods(content),
              path: routePathFromSegments(dirSegments),
              file: file.rel,
            });
          }
        } else {
          // pages router: ignore special Next files and tests.
          if (/^_(app|document|error)\./.test(name) || /^(404|500)\./.test(name)) continue;
          const stem = name.replace(/\.[^.]+$/, "");
          const isApi = dirSegments[0] === "api";
          const routeSegments = [...dirSegments];
          if (stem !== "index") routeSegments.push(stem);
          if (isApi) {
            apiFiles.add(file.rel);
            const content = readText(file.abs) ?? "";
            apiRoutes.push({
              methods: extractHttpMethods(content),
              path: routePathFromSegments(routeSegments),
              file: file.rel,
            });
          } else {
            pageFiles.add(file.rel);
            pageRoutes.push({ route: routePathFromSegments(routeSegments), file: file.rel });
          }
        }
      }
    }
  }

  // Deduplicate and sort deterministically.
  const seenRoutes = new Set<string>();
  const uniquePages = pageRoutes
    .filter((r) => {
      const key = `${r.route}\u0000${r.file}`;
      if (seenRoutes.has(key)) return false;
      seenRoutes.add(key);
      return true;
    })
    .sort((a, b) => a.route.localeCompare(b.route) || a.file.localeCompare(b.file));

  const seenApis = new Set<string>();
  const uniqueApis = apiRoutes
    .filter((r) => {
      const key = `${r.path}\u0000${r.file}\u0000${r.methods.join(",")}`;
      if (seenApis.has(key)) return false;
      seenApis.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        a.file.localeCompare(b.file) ||
        a.methods.join(",").localeCompare(b.methods.join(","))
    );

  return {
    pageRoutes: uniquePages,
    apiRoutes: uniqueApis,
    pageFiles: [...pageFiles].sort((a, b) => a.localeCompare(b)),
    apiFiles: [...apiFiles].sort((a, b) => a.localeCompare(b)),
  };
}

function scanGoRoutes(root: string, goMods: GoModInfo[]): EndpointEntry[] {
  const entries: EndpointEntry[] = [];
  for (const mod of goMods) {
    const baseAbs = mod.dir === "." ? root : join(root, mod.dir);
    const files = walkFiles(root, baseAbs, { maxDepth: 8, maxFiles: 400 }).filter((f) =>
      f.name.endsWith(".go")
    );
    for (const file of files) {
      if (isTestOrStoryFile(file.name)) continue;
      const content = readText(file.abs, 80 * 1024);
      if (!content) continue;
      const methodRe =
        /\.(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|Get|Post|Put|Patch|Delete)\(\s*"(\/[^"]*)"/g;
      let match: RegExpExecArray | null;
      while ((match = methodRe.exec(content)) !== null) {
        const method = (match[1] ?? "").toUpperCase();
        const path = match[2];
        if (!path) continue;
        entries.push({
          methods: [method],
          path,
          file: file.rel,
        });
      }
      const handleRe = /\b(?:HandleFunc|Handle)\(\s*"(\/[^"]*)"/g;
      while ((match = handleRe.exec(content)) !== null) {
        if (match[1]) entries.push({ methods: [], path: match[1], file: file.rel });
      }
    }
  }
  const seen = new Set<string>();
  return entries
    .filter((e) => {
      const key = `${e.methods.join(",")}\u0000${e.path}\u0000${e.file}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        a.file.localeCompare(b.file) ||
        a.methods.join(",").localeCompare(b.methods.join(","))
    );
}

// ---------------------------------------------------------------------------
// Components / state patterns / docs / tests
// ---------------------------------------------------------------------------

function isComponentCandidate(rel: string): boolean {
  const segments = rel.split("/");
  const base = segments[segments.length - 1] ?? "";
  const lower = base.toLowerCase();
  if (!/\.(tsx|jsx|vue|svelte)$/.test(lower)) return false;
  if (isTestOrStoryFile(base)) return false;
  const stem = base.replace(/\.[^.]+$/, "");
  const inAppOrPages = segments.slice(0, -1).some((s) => s === "app" || s === "pages");
  if (inAppOrPages) {
    if (
      /^(page|route|layout|template|loading|error|global-error|not-found|default)$/.test(stem)
    ) {
      return false;
    }
  }
  if (segments.slice(0, -1).some((s) => ["components", "component", "ui", "widgets"].includes(s))) {
    return true;
  }
  if (!inAppOrPages && /^[A-Z]/.test(stem)) return true;
  return false;
}

function extractComponentNames(content: string, stem: string): string[] {
  const names = new Set<string>();
  const regexes = [
    /export\s+(?:default\s+)?(?:async\s+)?(?:function|class)\s+([A-Z][A-Za-z0-9_]*)/g,
    /export\s+(?:default\s+)?(?:const|let|var)\s+([A-Z][A-Za-z0-9_]*)\b/g,
  ];
  for (const re of regexes) {
    let match: RegExpExecArray | null;
    while ((match = re.exec(content)) !== null) {
      if (match[1]) names.add(match[1]);
    }
  }
  const braceRe = /export\s*\{([^}]+)\}/g;
  let braceMatch: RegExpExecArray | null;
  while ((braceMatch = braceRe.exec(content)) !== null) {
    const body = braceMatch[1] ?? "";
    for (const rawEntry of body.split(",")) {
      const entry = rawEntry.trim();
      if (!entry || /^type\b/.test(entry)) continue;
      const parts = entry.split(/\s+as\s+/);
      const name = (parts[parts.length - 1] ?? "").trim();
      if (/^[A-Z][A-Za-z0-9_]*$/.test(name) && name !== "default") names.add(name);
    }
  }
  if (names.size === 0) {
    if (stem.length > 0) names.add(stem);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function scanComponents(root: string, files: WalkedFile[]): ComponentEntry[] {
  const entries: ComponentEntry[] = [];
  for (const file of files) {
    if (!isComponentCandidate(file.rel)) continue;
    const stem = file.name.replace(/\.[^.]+$/, "");
    const content = readText(file.abs, 40 * 1024) ?? "";
    entries.push({ file: file.rel, names: extractComponentNames(content, stem) });
  }
  return entries.sort((a, b) => a.file.localeCompare(b.file));
}

interface StateScan {
  stores: string[];
  hooks: string[];
  contextFiles: string[];
  fetchFiles: string[];
  queryFiles: string[];
  stateImportFiles: string[];
  dataFiles: string[];
}

function scanStatePatterns(root: string, files: WalkedFile[]): StateScan {
  const stores = new Set<string>();
  const hooks = new Set<string>();
  const contextFiles = new Set<string>();
  const fetchFiles = new Set<string>();
  const queryFiles = new Set<string>();
  const stateImportFiles = new Set<string>();
  const dataFiles = new Set<string>();
  const sourceExts = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"];
  let scanned = 0;

  for (const file of files) {
    const lower = file.name.toLowerCase();
    const isSource = sourceExts.some((ext) => lower.endsWith(ext));
    const isGo = lower.endsWith(".go");
    if (!isSource && !isGo) continue;
    if (isTestOrStoryFile(file.name)) continue;
    const segments = file.rel.split("/");
    const stem = file.name.replace(/\.[^.]+$/, "");

    if (isSource) {
      if (segments.slice(0, -1).some((s) => s === "hooks") || /^use[A-Z0-9_]/.test(stem)) {
        hooks.add(file.rel);
      }
      if (
        segments.slice(0, -1).some((s) => s === "store" || s === "stores" || s === "state") ||
        /\.(store|slice)$/.test(stem) ||
        /^(store|appStore|store\.config)$/.test(stem)
      ) {
        stores.add(file.rel);
      }
    }

    if (scanned >= 1000) continue;
    scanned += 1;
    const content = readText(file.abs, 48 * 1024);
    if (!content) continue;

    if (isGo) {
      if (/\b(database\/sql|jackc\/pgx|jmoiron\/sqlx|gorm\.io\/gorm)\b/.test(content)) {
        dataFiles.add(file.rel);
      }
      continue;
    }
    if (/\b(?:React\.)?createContext\s*\(/.test(content)) contextFiles.add(file.rel);
    if (/\bfetch\s*\(/.test(content) || /from\s+["'](?:axios|ky)["']/.test(content)) {
      fetchFiles.add(file.rel);
    }
    if (
      /from\s+["'](?:@tanstack\/react-query|react-query|swr|@trpc\/client)["']/.test(content)
    ) {
      queryFiles.add(file.rel);
    }
    if (
      /from\s+["'](?:zustand|redux|react-redux|@reduxjs\/toolkit|jotai|recoil|mobx|valtio)["']/.test(
        content
      )
    ) {
      stateImportFiles.add(file.rel);
      stores.add(file.rel);
    }
    if (
      /from\s+["'](?:pg|better-sqlite3|sqlite3|@prisma\/client|drizzle-orm|mongoose|redis|ioredis)["']/.test(
        content
      ) ||
      /require\s*\(\s*["'](?:pg|better-sqlite3|sqlite3)["']\s*\)/.test(content)
    ) {
      dataFiles.add(file.rel);
    }
  }

  const sorted = (s: Set<string>): string[] => [...s].sort((a, b) => a.localeCompare(b));
  return {
    stores: sorted(stores),
    hooks: sorted(hooks),
    contextFiles: sorted(contextFiles),
    fetchFiles: sorted(fetchFiles),
    queryFiles: sorted(queryFiles),
    stateImportFiles: sorted(stateImportFiles),
    dataFiles: sorted(dataFiles),
  };
}

function extractDocExcerpt(raw: string, limit: number): string {
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  const lines = withoutComments
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trimEnd());
  const kept = lines.filter(
    (line) => !/(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*\s*[:=]\s*\S+/i.test(line)
  );
  let text = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  text = redactSecrets(text);
  if (text.length > limit) text = `${text.slice(0, Math.max(0, limit - 1))}…`;
  return text;
}

function readDocs(root: string, files: WalkedFile[]): { docs: DocEntry[]; docFiles: string[] } {
  const docNames = new Set(["AGENTS.md", "README.md", "CLAUDE.md", "CONTRIBUTING.md"]);
  const candidates = files
    .filter((f) => {
      const segments = f.rel.split("/");
      return segments.length <= 3 && docNames.has(f.name);
    })
    .sort((a, b) => a.rel.localeCompare(b.rel));
  const docs: DocEntry[] = [];
  const docFiles: string[] = [];
  for (const file of candidates) {
    if (docs.length >= MAX_DOCS) break;
    const raw = readText(file.abs, 16 * 1024);
    if (!raw || raw.trim().length === 0) continue;
    const excerpt = extractDocExcerpt(raw, MAX_DOC_CHARS);
    if (!excerpt) continue;
    docFiles.push(file.rel);
    docs.push({ file: file.rel, text: excerpt });
  }
  return { docs, docFiles };
}

function makeScriptCommand(pm: string, name: string): string {
  if (pm === "npm" && name === "test") return "npm test";
  return `${pm} run ${name}`;
}

function readTestCommands(
  root: string,
  packages: PackageInfo[],
  goMods: GoModInfo[]
): TestCommand[] {
  const commands: TestCommand[] = [];
  const scriptPriority = (name: string): number => {
    const lower = name.toLowerCase();
    if (lower === "test") return 0;
    if (lower.startsWith("test:")) return 1;
    if (lower === "typecheck" || lower === "type-check") return 2;
    if (lower === "lint") return 3;
    if (lower === "build") return 4;
    if (/(verify|check|e2e)/.test(lower)) return 5;
    if (lower.startsWith("test") || lower.endsWith(":test")) return 6;
    return 99;
  };
  for (const pkg of packages) {
    const names = Object.keys(pkg.scripts)
      .filter((name) => scriptPriority(name) < 99)
      .sort((a, b) => scriptPriority(a) - scriptPriority(b) || a.localeCompare(b))
      .slice(0, 8);
    for (const name of names) {
      commands.push({
        scope: pkg.scope,
        command: makeScriptCommand(pkg.packageManager, name),
        detail: sanitizeInline(pkg.scripts[name] ?? "", 90),
      });
    }
  }

  // Makefile targets (root and project roots).
  for (const rel of ["."]) {
    const abs = rel === "." ? root : join(root, rel);
    for (const makefile of ["Makefile", "makefile"]) {
      const file = join(abs, makefile);
      if (!isFileNoSymlink(file)) continue;
      const content = readText(file, 64 * 1024);
      if (!content) continue;
      const targets = new Set<string>();
      const re = /^([A-Za-z0-9_.-]+)\s*:(?!=)/gm;
      let match: RegExpExecArray | null;
      while ((match = re.exec(content)) !== null) {
        const target = match[1];
        if (!target) continue;
        if (/(test|lint|build|check|verify|typecheck|e2e|fmt|format)/i.test(target)) {
          targets.add(target);
        }
      }
      for (const target of [...targets].sort((a, b) => a.localeCompare(b)).slice(0, 10)) {
        commands.push({ scope: "root", command: `make ${target}` });
      }
      break;
    }
  }

  for (const mod of goMods) {
    commands.push({ scope: mod.scope, command: "go test ./..." });
    commands.push({ scope: mod.scope, command: "go build ./..." });
  }

  // Deduplicate by scope+command, preserving first occurrence.
  const seen = new Set<string>();
  return commands.filter((c) => {
    const key = `${c.scope}\u0000${c.command}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// ---------------------------------------------------------------------------
// Analysis entry point
// ---------------------------------------------------------------------------

function analyzeProject(root: string): ProjectAnalysis {
  const projectRoots = discoverProjectRoots(root);
  const top = listTopLevel(root);
  const sensitiveFiles = collectSensitiveFiles(root);
  const packages = readPackages(root, projectRoots);
  const goMods = readGoMods(root, projectRoots);
  const frontend = scanFrontendRoutes(root, projectRoots);
  const goRoutes = scanGoRoutes(root, goMods);
  const allFiles = walkFiles(root, root);
  const components = scanComponents(root, allFiles);
  const state = scanStatePatterns(root, allFiles);
  const { docs } = readDocs(root, allFiles);
  const testCommands = readTestCommands(root, packages, goMods);

  const projectName = packages.find((p) => p.name)?.name ?? goMods.find((m) => m.module)?.module ?? null;
  const packageManager = packages.length > 0 ? packages[0].packageManager : null;

  return {
    root,
    projectName,
    projectRoots,
    topLevel: top.entries,
    sensitiveFiles,
    packages,
    goMods,
    pageRoutes: frontend.pageRoutes,
    apiRoutes: [...frontend.apiRoutes, ...goRoutes].sort(
      (a, b) =>
        a.path.localeCompare(b.path) ||
        a.file.localeCompare(b.file) ||
        a.methods.join(",").localeCompare(b.methods.join(","))
    ),
    components,
    stores: state.stores,
    hooks: state.hooks,
    contextFiles: state.contextFiles,
    fetchFiles: state.fetchFiles,
    queryFiles: state.queryFiles,
    stateImportFiles: state.stateImportFiles,
    dataFiles: state.dataFiles,
    docs,
    testCommands,
    packageManager,
  };
}

/** Sorted relative paths/endpoints for selective retrieval of project context. */
export function collectProjectContextPaths(worktreePath: string): ProjectContextPaths {
  const root = resolve(worktreePath);
  const analysis = analyzeProject(root);
  return {
    projectRoots: analysis.projectRoots,
    topLevel: analysis.topLevel,
    routes: analysis.pageRoutes.map((r) => `${r.route} (${r.file})`),
    pageFiles: analysis.pageRoutes.map((r) => r.file).sort((a, b) => a.localeCompare(b)),
    apiRoutes: analysis.apiRoutes.map(
      (r) => `${r.methods.length > 0 ? r.methods.join(",") : "ANY"} ${r.path} (${r.file})`
    ),
    apiFiles: [...new Set(analysis.apiRoutes.map((r) => r.file))].sort((a, b) => a.localeCompare(b)),
    componentFiles: analysis.components.map((c) => c.file),
    storeFiles: analysis.stores,
    hookFiles: analysis.hooks,
    contextFiles: analysis.contextFiles,
    docFiles: analysis.docs.map((d) => d.file),
    sensitiveFiles: analysis.sensitiveFiles,
    protectedPaths: [...PROTECTED_PATHS],
  };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function formatPathList(paths: string[], limit = 8): string {
  if (paths.length === 0) return "none";
  const shown = paths.slice(0, limit).map((p) => `\`${p}\``);
  if (paths.length > limit) shown.push(`(+${paths.length - limit} more)`);
  return shown.join(", ");
}

function renderSection(lines: string[], title: string, body: string[]): void {
  lines.push("");
  lines.push(`## ${title}`);
  lines.push("");
  if (body.length === 0) lines.push("- None detected.");
  else lines.push(...body);
}

function renderContext(analysis: ProjectAnalysis, sha: string | null): string {
  const lines: string[] = [];
  lines.push("# Project Context");
  lines.push("");
  if (analysis.projectName) lines.push(`Project: ${sanitizeInline(analysis.projectName, 120)}`);
  if (sha) lines.push(`Revision: ${sha}`);
  if (analysis.packageManager) lines.push(`Package manager: ${analysis.packageManager}`);
  if (analysis.projectRoots.length > 1 || analysis.projectRoots[0] !== ".") {
    lines.push(`Project roots: ${analysis.projectRoots.map((r) => `\`${r}\``).join(", ")}`);
  }

  // Stack
  const stackLines: string[] = [];
  for (const pkg of analysis.packages) {
    const labels = packageLabels(analysis.root, pkg);
    const name = pkg.name ? ` (${sanitizeInline(pkg.name, 80)})` : "";
    const detail = labels.length > 0 ? labels.join(", ") : `package.json with ${Object.keys(pkg.deps).length} dependencies`;
    stackLines.push(`- ${pkg.scope}${name}: ${detail}; package manager ${pkg.packageManager}`);
  }
  for (const mod of analysis.goMods) {
    const bits: string[] = [];
    if (mod.goVersion) bits.push(`Go@${sanitizeInline(mod.goVersion, 20)}`);
    else bits.push("Go");
    if (mod.module) bits.push(`module ${sanitizeInline(mod.module, 120)}`);
    const labels = goLabels(mod);
    if (labels.length > 0) bits.push(labels.join(", "));
    else if (mod.deps.length > 0) bits.push(`${mod.deps.length} modules`);
    stackLines.push(`- ${mod.scope}: ${bits.join("; ")}`);
  }
  if (stackLines.length === 0) {
    const markers = scanStackMarkerFiles(analysis.root);
    if (markers.length > 0) stackLines.push(`- General: ${markers.join(", ")}`);
  }
  renderSection(lines, "Stack", stackLines);

  // Structure
  const dirs = analysis.topLevel.filter((e) => e.endsWith("/"));
  const files = analysis.topLevel.filter((e) => !e.endsWith("/"));
  const structureLines: string[] = [];
  if (dirs.length > 0) structureLines.push(`- Directories: ${dirs.map((d) => `\`${d}\``).join(", ")}`);
  if (files.length > 0) structureLines.push(`- Files: ${files.map((f) => `\`${f}\``).join(", ")}`);
  renderSection(lines, "Structure", structureLines);

  // Routes / pages
  const routeLines: string[] = [];
  for (const route of analysis.pageRoutes.slice(0, MAX_ROUTES)) {
    routeLines.push(`- ${route.route} (\`${route.file}\`)`);
  }
  if (analysis.pageRoutes.length > MAX_ROUTES) {
    routeLines.push(`- ... ${analysis.pageRoutes.length - MAX_ROUTES} more route(s)`);
  }
  renderSection(lines, "Routes & Pages", routeLines);

  // API routes
  const apiLines: string[] = [];
  for (const api of analysis.apiRoutes.slice(0, MAX_API_ROUTES)) {
    const methods = api.methods.length > 0 ? api.methods.join(", ") : "ANY";
    apiLines.push(`- ${methods} ${api.path} (\`${api.file}\`)`);
  }
  if (analysis.apiRoutes.length > MAX_API_ROUTES) {
    apiLines.push(`- ... ${analysis.apiRoutes.length - MAX_API_ROUTES} more API route(s)`);
  }
  renderSection(lines, "API Routes & Contracts", apiLines);

  // Components
  const componentLines: string[] = [];
  for (const comp of analysis.components.slice(0, MAX_COMPONENTS)) {
    const names = comp.names.slice(0, 8);
    const suffix = comp.names.length > 8 ? `, +${comp.names.length - 8}` : "";
    componentLines.push(`- \`${comp.file}\`: ${names.join(", ")}${suffix}`);
  }
  if (analysis.components.length > MAX_COMPONENTS) {
    componentLines.push(`- ... ${analysis.components.length - MAX_COMPONENTS} more component file(s)`);
  }
  renderSection(lines, "Reusable UI Components", componentLines);

  // State & data patterns
  const stateLines: string[] = [];
  const stateLibs = new Set<string>();
  const queryLibs = new Set<string>();
  const dataLibs = new Set<string>();
  for (const pkg of analysis.packages) {
    for (const dep of Object.keys(pkg.deps)) {
      if (["zustand", "redux", "react-redux", "@reduxjs/toolkit", "jotai", "recoil", "mobx", "valtio"].includes(dep)) {
        stateLibs.add(DEP_LABELS[dep] ?? dep);
      }
      if (["@tanstack/react-query", "react-query", "swr", "@trpc/client"].includes(dep)) {
        queryLibs.add(DEP_LABELS[dep] ?? dep);
      }
      if (["pg", "@prisma/client", "drizzle-orm", "mongoose", "better-sqlite3", "redis", "ioredis"].includes(dep)) {
        dataLibs.add(DEP_LABELS[dep] ?? dep);
      }
    }
  }
  if (stateLibs.size > 0) {
    stateLines.push(`- State libraries: ${[...stateLibs].sort().join(", ")} (package.json)`);
  }
  if (queryLibs.size > 0) {
    stateLines.push(`- Data fetching libraries: ${[...queryLibs].sort().join(", ")} (package.json)`);
  }
  if (analysis.stores.length > 0) stateLines.push(`- Stores: ${formatPathList(analysis.stores, 8)}`);
  if (analysis.hooks.length > 0) stateLines.push(`- Hooks: ${formatPathList(analysis.hooks, 8)}`);
  if (analysis.contextFiles.length > 0) {
    stateLines.push(
      `- React context: ${analysis.contextFiles.length} file(s) (${formatPathList(analysis.contextFiles, 5)})`
    );
  }
  if (analysis.fetchFiles.length > 0) {
    stateLines.push(
      `- Fetch/HTTP client usage: ${analysis.fetchFiles.length} file(s) (${formatPathList(analysis.fetchFiles, 5)})`
    );
  }
  if (analysis.queryFiles.length > 0) {
    stateLines.push(`- Query hook usage: ${formatPathList(analysis.queryFiles, 5)}`);
  }
  if (analysis.stateImportFiles.length > 0) {
    stateLines.push(`- Store imports: ${formatPathList(analysis.stateImportFiles, 5)}`);
  }
  if (dataLibs.size > 0 || analysis.dataFiles.length > 0) {
    const parts: string[] = [];
    if (dataLibs.size > 0) parts.push(`${[...dataLibs].sort().join(", ")} (package.json)`);
    if (analysis.dataFiles.length > 0) {
      parts.push(`${analysis.dataFiles.length} file(s) (${formatPathList(analysis.dataFiles, 5)})`);
    }
    stateLines.push(`- Data layer: ${parts.join("; ")}`);
  }
  renderSection(lines, "State & Data Patterns", stateLines);

  // Conventions
  const conventionLines: string[] = [];
  for (const doc of analysis.docs) {
    conventionLines.push(`### ${doc.file}`);
    const indented = doc.text
      .split("\n")
      .map((line) => (line.trim().length === 0 ? "" : line))
      .join("\n");
    conventionLines.push(indented);
    conventionLines.push("");
  }
  while (conventionLines.length > 0 && conventionLines[conventionLines.length - 1] === "") {
    conventionLines.pop();
  }
  renderSection(lines, "Conventions", conventionLines);

  // Test commands
  const testLines: string[] = [];
  for (const cmd of analysis.testCommands) {
    const detail = cmd.detail ? ` (${cmd.detail})` : "";
    testLines.push(`- ${cmd.scope}: \`${cmd.command}\`${detail}`);
  }
  if (testLines.length === 0) {
    testLines.push("- No test command detected (no package.json scripts, go.mod, or Makefile).");
  }
  renderSection(lines, "Test Commands", testLines);

  // Protected paths
  const protectedLines: string[] = [];
  protectedLines.push(`- Never modify: ${PROTECTED_PATHS.join(", ")}.`);
  protectedLines.push(
    "- Never read or emit secret values: .env, .env.*, *.pem, *.key, *.p12, credentials/auth files (contents are never included in this context)."
  );
  protectedLines.push(
    "- Ignore generated/vendor dirs: .git/, node_modules/, data/, .next/, dist/, build/, coverage/."
  );
  if (analysis.sensitiveFiles.length > 0) {
    protectedLines.push(
      `- Sensitive files present (contents omitted): ${formatPathList(analysis.sensitiveFiles, 12)}`
    );
  }
  renderSection(lines, "Protected / Off-limits Paths", protectedLines);

  return redactSecrets(`${lines.join("\n").trimEnd()}\n`);
}

function capContext(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n...[context truncated]";
  if (maxChars <= marker.length) return text.slice(0, maxChars);
  let cut = text.slice(0, maxChars - marker.length);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > cut.length * 0.6) cut = cut.slice(0, lastNewline);
  return `${cut}${marker}`.slice(0, maxChars);
}

function defaultCacheDir(): string {
  const dataDir = process.env.BUILDER_DATA_DIR ?? join(process.cwd(), "data");
  return join(dataDir, "context");
}

/**
 * Build the deterministic project context markdown for a worktree.
 *
 * Pure with respect to source files (read-only). When the directory is a
 * git repo and caching is enabled, the result is cached as
 * `<cacheDir>/<HEAD sha>.md`; a new HEAD SHA produces a new cache entry.
 */
export function buildProjectContext(
  worktreePath: string,
  opts: ProjectContextOptions = {}
): string {
  const root = resolve(worktreePath);
  const maxChars =
    opts.maxChars !== undefined && Number.isFinite(opts.maxChars) && opts.maxChars > 0
      ? Math.floor(opts.maxChars)
      : DEFAULT_CONTEXT_MAX_CHARS;
  const useCache = opts.cache !== false;
  const sha = useCache ? projectContextGitSha(root) : null;
  const cacheDir = resolve(opts.cacheDir ?? defaultCacheDir());
  const cacheFile = sha ? join(cacheDir, `${sha}.md`) : null;

  if (useCache && cacheFile && existsSync(cacheFile)) {
    const cached = readText(cacheFile, 256 * 1024);
    if (cached && cached.length > 0) return capContext(cached, maxChars);
  }

  const analysis = analyzeProject(root);
  const markdown = capContext(renderContext(analysis, sha), maxChars);

  if (useCache && cacheFile && maxChars >= DEFAULT_CONTEXT_MAX_CHARS) {
    const tmp = join(cacheDir, `.${sha}.${process.pid}.tmp`);
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(tmp, markdown, "utf8");
      renameSync(tmp, cacheFile);
    } catch {
      // Cache writes are best-effort (read-only data dir / concurrent runs).
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore
      }
    }
  }

  return markdown;
}
