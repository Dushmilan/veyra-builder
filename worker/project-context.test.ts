import { afterAll, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildProjectContext,
  collectProjectContextPaths,
  DEFAULT_CONTEXT_MAX_CHARS,
  projectContextGitSha,
} from "./project-context";

const TMP_ROOT = mkdtempSync(join(tmpdir(), "veyra-project-context-test-"));
let seq = 0;

afterAll(() => {
  rmSync(TMP_ROOT, { recursive: true, force: true });
});

function writeFixtureFile(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function makeFixture(label: string): string {
  seq += 1;
  const root = join(TMP_ROOT, `${label}-${seq}`);
  mkdirSync(root, { recursive: true });
  writeFixtureFile(
    root,
    "package.json",
    JSON.stringify(
      {
        name: "fixture-app",
        dependencies: {
          next: "16.0.0",
          react: "19.0.0",
          zustand: "5.0.0",
          "@tanstack/react-query": "5.0.0",
          pg: "8.11.0",
        },
        devDependencies: {
          typescript: "5.7.0",
          vitest: "3.0.0",
          "@playwright/test": "1.49.0",
        },
        scripts: {
          test: "vitest run",
          build: "next build",
          lint: "eslint .",
          dev: "next dev",
        },
      },
      null,
      2
    )
  );
  writeFixtureFile(root, "tsconfig.json", '{"compilerOptions":{"strict":true}}');
  writeFixtureFile(
    root,
    "AGENTS.md",
    "# Fixture conventions\n\n- Use server components by default.\n- Tests live beside source.\n\nAPI_KEY=fixture_agents_secret_value\n"
  );
  writeFixtureFile(
    root,
    "README.md",
    "# Fixture App\n\nRun npm test before shipping.\nKeep components small.\nAPI_KEY=fixture_readme_secret_value\n"
  );
  writeFixtureFile(root, "app/page.tsx", "export default function Home() { return null; }\n");
  writeFixtureFile(
    root,
    "app/(dashboard)/dashboard/page.tsx",
    "export default function Dashboard() { return null; }\n"
  );
  writeFixtureFile(
    root,
    "app/api/feedback/route.ts",
    "export async function GET() {}\nexport async function POST() {}\n"
  );
  writeFixtureFile(
    root,
    "app/api/items/[id]/route.ts",
    "export const DELETE = async () => {};\n"
  );
  writeFixtureFile(
    root,
    "pages/about.tsx",
    "export default function About() { return null; }\n"
  );
  writeFixtureFile(
    root,
    "pages/api/legacy.ts",
    'export default function handler(req, res) { if (req.method === "PUT") { res.end(); } }\n'
  );
  writeFixtureFile(
    root,
    "components/Button.tsx",
    "export function Button() { return null; }\nexport default Button;\n"
  );
  writeFixtureFile(
    root,
    "src/components/Modal.tsx",
    "export const Modal = () => null;\nexport const ModalHeader = () => null;\n"
  );
  writeFixtureFile(
    root,
    "src/stores/taskStore.ts",
    'import { create } from "zustand";\nexport const useTaskStore = create(() => ({}));\n'
  );
  writeFixtureFile(
    root,
    "src/hooks/useTasks.ts",
    'export function useTasks() { return fetch("/api/tasks"); }\n'
  );
  writeFixtureFile(
    root,
    "src/context/ThemeContext.tsx",
    "import { createContext } from 'react';\nexport const ThemeContext = createContext(null);\n"
  );
  writeFixtureFile(
    root,
    "backend/go.mod",
    "module example.com/fixture\n\ngo 1.22\n\nrequire (\n\tgithub.com/go-chi/chi/v5 v5.0.0\n\tgithub.com/jackc/pgx/v5 v5.5.0\n)\n"
  );
  writeFixtureFile(
    root,
    "backend/main.go",
    'package main\nfunc routes(r chi.Router) {\n  r.Get("/api/users", handler)\n  r.Post("/api/users", handler)\n}\n'
  );
  writeFixtureFile(
    root,
    "backend/db.go",
    'package main\nimport "database/sql"\nvar db *sql.DB\n'
  );
  writeFixtureFile(
    root,
    "Makefile",
    "test:\n\tnpm test\n\nlint:\n\tnpm run lint\n"
  );
  // Sensitive files whose values must never leak into the context.
  writeFixtureFile(
    root,
    ".env",
    "API_KEY=fixture_env_secret_123\nDATABASE_URL=postgres://user:fixture_db_password@localhost/db\n"
  );
  writeFixtureFile(root, ".env.local", "TOKEN=fixture_env_local_secret_456\n");
  writeFixtureFile(root, "private.pem", "-----BEGIN PRIVATE KEY-----\nPEM_SECRET_BODY\n-----END PRIVATE KEY-----\n");
  writeFixtureFile(root, "data/secret.txt", "DATA_SECRET_VALUE\n");
  writeFixtureFile(root, "node_modules/some-pkg/index.js", "module.exports = 'NODE_MODULES_SECRET_VALUE';\n");
  return root;
}

describe("buildProjectContext", () => {
  test("summarizes stack, routes, APIs, components, state, conventions, tests, and protected paths", () => {
    const root = makeFixture("full");
    const cacheDir = join(TMP_ROOT, "non-git-cache");
    const markdown = buildProjectContext(root, { cacheDir });

    expect(markdown).toContain("# Project Context");
    expect(markdown).toContain("Project: fixture-app");
    expect(markdown).toContain("Package manager: npm");

    // Stack
    expect(markdown).toContain("Next.js@16.0.0");
    expect(markdown).toContain("React@19.0.0");
    expect(markdown).toContain("Zustand@5.0.0");
    expect(markdown).toContain("TanStack Query@5.0.0");
    expect(markdown).toContain("TypeScript");
    expect(markdown).toContain("Vitest@3.0.0");
    expect(markdown).toContain("Playwright@1.49.0");
    expect(markdown).toContain("Go@1.22");
    expect(markdown).toContain("module example.com/fixture");
    expect(markdown).toContain("chi");
    expect(markdown).toContain("pgx");

    // Structure (top-level dirs/files; ignored dirs absent from structure)
    expect(markdown).toContain("## Structure");
    expect(markdown).toContain("`app/`");
    expect(markdown).toContain("`backend/`");
    expect(markdown).toContain("`components/`");

    // Routes / API contracts
    expect(markdown).toContain("## Routes & Pages");
    expect(markdown).toContain("- / (`app/page.tsx`)");
    expect(markdown).toContain("- /dashboard (`app/(dashboard)/dashboard/page.tsx`)");
    expect(markdown).toContain("- /about (`pages/about.tsx`)");
    expect(markdown).toContain("GET, POST /api/feedback (`app/api/feedback/route.ts`)");
    expect(markdown).toContain("DELETE /api/items/[id] (`app/api/items/[id]/route.ts`)");
    expect(markdown).toContain("PUT /api/legacy (`pages/api/legacy.ts`)");
    expect(markdown).toContain("GET /api/users (`backend/main.go`)");
    expect(markdown).toContain("POST /api/users (`backend/main.go`)");

    // Components
    expect(markdown).toContain("## Reusable UI Components");
    expect(markdown).toContain("`components/Button.tsx`: Button");
    expect(markdown).toContain("`src/components/Modal.tsx`: Modal, ModalHeader");

    // State/data patterns
    expect(markdown).toContain("## State & Data Patterns");
    expect(markdown).toContain("State libraries: Zustand (package.json)");
    expect(markdown).toContain("Data fetching libraries: TanStack Query");
    expect(markdown).toContain("`src/stores/taskStore.ts`");
    expect(markdown).toContain("`src/hooks/useTasks.ts`");
    expect(markdown).toContain("React context: 1 file(s)");
    expect(markdown).toContain("`src/context/ThemeContext.tsx`");
    expect(markdown).toContain("Fetch/HTTP client usage");
    expect(markdown).toContain("Data layer:");
    expect(markdown).toContain("`backend/db.go`");

    // Conventions from AGENTS.md + README.md
    expect(markdown).toContain("## Conventions");
    expect(markdown).toContain("Use server components by default.");
    expect(markdown).toContain("Run npm test before shipping.");
    expect(markdown).toContain("Keep components small.");

    // Test commands
    expect(markdown).toContain("`npm test` (vitest run)");
    expect(markdown).toContain("`npm run build` (next build)");
    expect(markdown).toContain("`npm run lint` (eslint .)");
    expect(markdown).toContain("`make test`");
    expect(markdown).toContain("`make lint`");
    expect(markdown).toContain("`go test ./...`");
    expect(markdown).not.toContain("`npm run dev`");

    // Protected / off-limits
    expect(markdown).toContain("## Protected / Off-limits Paths");
    expect(markdown).toContain("Never modify: Makefile, .github/, deploy/, scripts/, next.config.*");
    expect(markdown).toContain("Sensitive files present (contents omitted)");
    expect(markdown).toContain("`.env`");
    expect(markdown).toContain("`private.pem`");

    // No secrets anywhere.
    for (const secret of [
      "fixture_env_secret_123",
      "fixture_db_password",
      "fixture_env_local_secret_456",
      "fixture_agents_secret_value",
      "fixture_readme_secret_value",
      "PEM_SECRET_BODY",
      "DATA_SECRET_VALUE",
      "NODE_MODULES_SECRET_VALUE",
    ]) {
      expect(markdown).not.toContain(secret);
    }
    expect(markdown).not.toContain(root);

    // Non-git dirs never write a cache.
    expect(existsSync(cacheDir)).toBe(false);
    expect(markdown.length).toBeLessThanOrEqual(DEFAULT_CONTEXT_MAX_CHARS);
  });

  test("is deterministic and caps output size", () => {
    const root = makeFixture("caps");
    const first = buildProjectContext(root, { cache: false });
    const second = buildProjectContext(root, { cache: false });
    expect(first).toBe(second);

    const capped = buildProjectContext(root, { cache: false, maxChars: 600 });
    expect(capped.length).toBeLessThanOrEqual(600);
    expect(capped).toContain("[context truncated]");
    expect(capped.startsWith("# Project Context")).toBe(true);

    // Verify every section is capped, not just the tail.
    const tiny = buildProjectContext(root, { cache: false, maxChars: 50 });
    expect(tiny.length).toBeLessThanOrEqual(50);
  });

  test("collectProjectContextPaths returns sorted selective paths", () => {
    const root = makeFixture("paths");
    const paths = collectProjectContextPaths(root);
    expect(paths.projectRoots).toEqual([".", "backend"]);
    expect(paths.pageFiles).toContain("app/page.tsx");
    expect(paths.pageFiles).toEqual([...paths.pageFiles].sort((a, b) => a.localeCompare(b)));
    expect(paths.routes).toContain("/dashboard (app/(dashboard)/dashboard/page.tsx)");
    expect(paths.apiRoutes).toContain("GET,POST /api/feedback (app/api/feedback/route.ts)");
    expect(paths.apiFiles).toContain("backend/main.go");
    expect(paths.componentFiles).toContain("components/Button.tsx");
    expect(paths.storeFiles).toContain("src/stores/taskStore.ts");
    expect(paths.hookFiles).toContain("src/hooks/useTasks.ts");
    expect(paths.contextFiles).toContain("src/context/ThemeContext.tsx");
    expect(paths.docFiles).toEqual(["AGENTS.md", "README.md"]);
    expect(paths.sensitiveFiles).toEqual([".env", ".env.local", "private.pem"]);
    expect(paths.protectedPaths).toContain("Makefile");
    expect(collectProjectContextPaths(root)).toEqual(paths);
  });

  test("caches by git HEAD SHA and invalidates on a new commit", () => {
    seq += 1;
    const root = join(TMP_ROOT, `git-fixture-${seq}`);
    mkdirSync(root, { recursive: true });
    writeFixtureFile(
      root,
      "package.json",
      JSON.stringify({ name: "git-fixture", scripts: { test: "vitest run" } })
    );
    writeFixtureFile(root, "app/page.tsx", "export default function Home() { return null; }\n");
    writeFixtureFile(root, "README.md", "# Git Fixture\n\nV1 convention.\n");
    const git = (args: string[]): string =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();
    git(["init", "-q"]);
    git(["add", "."]);
    git(["commit", "-q", "-m", "v1"]);
    const sha1 = git(["rev-parse", "HEAD"]);
    expect(projectContextGitSha(root)).toBe(sha1);

    const cacheDir = join(TMP_ROOT, `git-cache-${seq}`);
    const v1 = buildProjectContext(root, { cacheDir });
    expect(v1).toContain(`Revision: ${sha1}`);
    expect(v1).toContain("V1 convention.");
    const cacheFile1 = join(cacheDir, `${sha1}.md`);
    expect(existsSync(cacheFile1)).toBe(true);
    expect(readFileSync(cacheFile1, "utf8")).toBe(v1);
    expect(readdirSync(cacheDir).some((f) => f.endsWith(".tmp"))).toBe(false);

    // New commit -> new SHA -> new cache entry with updated content.
    writeFixtureFile(root, "README.md", "# Git Fixture\n\nV2 convention.\n");
    writeFixtureFile(root, "app/about/page.tsx", "export default function About() { return null; }\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "v2"]);
    const sha2 = git(["rev-parse", "HEAD"]);
    expect(sha2).not.toBe(sha1);
    const v2 = buildProjectContext(root, { cacheDir });
    expect(v2).toContain(`Revision: ${sha2}`);
    expect(v2).toContain("V2 convention.");
    expect(v2).toContain("/about");
    expect(existsSync(join(cacheDir, `${sha2}.md`))).toBe(true);

    // Uncommitted edits do not invalidate the HEAD-SHA cache.
    writeFixtureFile(root, "README.md", "# Git Fixture\n\nV3 uncommitted.\n");
    const cached = buildProjectContext(root, { cacheDir });
    expect(cached).toBe(v2);
    expect(cached).not.toContain("V3 uncommitted.");

    // cache:false bypasses the cache and sees the working tree.
    const uncached = buildProjectContext(root, { cacheDir, cache: false });
    expect(uncached).toContain("V3 uncommitted.");

    // maxChars caps a cached response without rewriting the cache.
    const cappedCached = buildProjectContext(root, { cacheDir, maxChars: 500 });
    expect(cappedCached.length).toBeLessThanOrEqual(500);
    expect(readFileSync(join(cacheDir, `${sha2}.md`), "utf8")).toBe(v2);
  });
});
