import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    poolOptions: {
      threads: { singleThread: true },
    },
    // Runtime scratch (per-org worktrees/mirrors/releases) must never be
    // collected as Builder tests.
    exclude: ["node_modules", "data/**"],
  },
});
