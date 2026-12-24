import { afterEach, describe, expect, test } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTaskContextPacket } from "./task-context";
import type { PlannedTask } from "./task-plan";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function makeWorktree(): string {
  const dir = join(tmpdir(), `veyra-task-context-${process.pid}-${Math.random().toString(36).slice(2)}`);
  dirs.push(dir);
  mkdirSync(join(dir, "frontend", "app", "dashboard"), { recursive: true });
  mkdirSync(join(dir, "frontend", "src", "components"), { recursive: true });
  mkdirSync(join(dir, "frontend", "src", "theme"), { recursive: true });
  mkdirSync(join(dir, "frontend", "src", "ignored"), { recursive: true });
  writeFileSync(join(dir, "frontend", "src", "theme", "tokens.css"), ":root { --accent: #123456; }\n");
  writeFileSync(
    join(dir, "frontend", "app", "dashboard", "page.tsx"),
    "export default function Dashboard(){ return <main>Dashboard</main>; }\n"
  );
  writeFileSync(
    join(dir, "frontend", "src", "components", "Hero.tsx"),
    "export function Hero(){ return <h1>Hero</h1>; }\n"
  );
  writeFileSync(join(dir, "frontend", "src", "ignored", "secret.ts"), "SECRET_TOKEN=abc123\n");
  writeFileSync(join(dir, "frontend", ".env.local"), "API_KEY=do-not-leak\n");
  writeFileSync(join(dir, "frontend", "src", "ignored", "unrelated.ts"), "export const nope = 1;\n");
  return dir;
}

function task(overrides: Partial<PlannedTask> = {}): PlannedTask {
  return {
    id: "core-theme",
    title: "Core theme",
    objective: "Apply the accent token",
    ownedPaths: ["frontend/src/theme/**"],
    affectedPages: ["dashboard"],
    reuseComponents: ["Hero"],
    acceptanceCriteria: ["Accent token is visible"],
    testDescriptors: [
      { kind: "component", target: "Hero", expectation: "Renders with accent styling" },
    ],
    ...overrides,
  };
}

describe("task-scoped context packets", () => {
  test("includes owned files and related routes/components but omits unrelated and secret files", () => {
    const dir = makeWorktree();
    const packet = buildTaskContextPacket({
      worktree: dir,
      task: task(),
      contract: { objective: "Theme", allowedPaths: ["frontend/**"] },
    });

    expect(packet).toContain("=== TASK CONTEXT PACKET");
    expect(packet).toContain("task: core-theme — Core theme");
    expect(packet).toContain("frontend/src/theme/tokens.css");
    expect(packet).toContain(":root { --accent: #123456; }");
    expect(packet).toContain("frontend/app/dashboard/page.tsx");
    expect(packet).toContain("frontend/src/components/Hero.tsx");
    expect(packet).toContain("page:dashboard");
    expect(packet).toContain("component:Hero");
    expect(packet).toContain('"kind":"component"');
    expect(packet).not.toContain("unrelated.ts");
    expect(packet).not.toContain("secret.ts");
    expect(packet).not.toContain(".env.local");
    expect(packet).not.toContain("do-not-leak");
  });

  test("redacts secret-shaped content and respects maxChars bound", () => {
    const dir = makeWorktree();
    writeFileSync(
      join(dir, "frontend", "src", "theme", "tokens.css"),
      ".x { content: 'API_KEY=supersecret'; }\n"
    );
    const packet = buildTaskContextPacket({
      worktree: dir,
      task: task(),
      contract: { objective: "Theme", allowedPaths: ["frontend/**"] },
      maxChars: 260,
    });
    expect(packet.length).toBeLessThanOrEqual(260);
    expect(packet).toContain("[task context truncated]");
  });

  test("missing worktree returns bounded metadata-only packet without throwing", () => {
    const packet = buildTaskContextPacket({
      worktree: join(tmpdir(), `veyra-missing-${process.pid}-${Math.random()}`),
      task: task(),
      contract: { objective: "Theme", allowedPaths: ["frontend/**"] },
    });
    expect(packet).toContain("Worktree files: unavailable");
    expect(packet).toContain("=== END TASK CONTEXT PACKET ===");
  });
});
