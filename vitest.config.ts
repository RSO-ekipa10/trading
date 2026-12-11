import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Unit tests only, no network. A single worker running one file at a time keeps a laptop quiet.
    include: ["tests/**/*.test.ts"],
    exclude: ["tests/integration/**", "node_modules/**"],
    fileParallelism: false,
    maxWorkers: 1,
    outputFile: { junit: "reports/junit.xml" },
    reporters: ["default", "junit"],
    coverage: {
      provider: "v8",
      reportsDirectory: "coverage",
      reporter: ["text", "lcov", "json-summary"],
      include: ["src/**/*.ts"],
      // main.ts only wires things together and the tests build the applications themselves; ports.ts holds interfaces.
      // The PostgreSQL adapter needs a database and is covered by the integration tests; the two commands only read
      // their arguments and hand over to code that is tested.
      exclude: ["src/main.ts", "src/usecases/ports.ts", "src/adapters/postgres/**", "src/seed-credits.ts", "src/replay.ts"],
      thresholds: { statements: 80, functions: 80, lines: 80 },
    },
  },
});
