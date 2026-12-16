import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // Run tests sequentially — some tests bind ports or write to disk
    // and parallel execution causes false failures
    pool: "forks",
    forks: {
      singleFork: false,
      maxForks: 4,
    },
    // Longer timeout for server integration tests
    testTimeout: 15_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "lcov", "html"],
      include: ["src/core/**", "src/api/**", "src/mcp/**", "src/storage/**", "src/workflow/**"],
      exclude: ["src/__tests__/**", "src/cli/**", "src/core/index.ts", "src/storage/index.ts", "src/workflow/index.ts", "src/storage/cloud/**"],
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 60,
      },
    },
  },
});
