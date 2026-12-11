import { defineConfig } from "vitest/config";

// Needs a Docker daemon: each file starts its own PostgreSQL 18 container through Testcontainers, so the files run one
// at a time and each gets room for the image pull and the start.
export default defineConfig({
  test: {
    include: ["tests/integration/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    maxWorkers: 1,
  },
});
