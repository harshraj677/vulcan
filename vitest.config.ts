import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Pure-function tests run in node — no DOM, no jsdom.
    environment: "node",
    // Co-locate *.test.ts files next to the source they exercise.
    include: ["src/**/*.test.ts"],
    // Skip the running server's worker imports etc. during unit tests.
    exclude: ["node_modules", "dist"],
    testTimeout: 10000,
  },
});
