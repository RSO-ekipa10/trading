import { defineConfig } from "vitest/config";

// Unit tests need no network. One worker, one file at a time, keeps a laptop quiet.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/integration/**", "node_modules/**"],
    maxWorkers: 1,
    fileParallelism: false,
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The composition root only wires things together; the tests build the applications themselves. The ports are
      // interfaces only.
      exclude: ["src/main.ts", "src/usecases/ports.ts"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: { lines: 80, functions: 80, statements: 80 },
    },
  },
});
