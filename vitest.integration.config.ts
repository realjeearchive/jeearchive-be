import { defineConfig } from "vitest/config";

// Integration tests against docker-compose.test.yml (step 8.1).
// One file at a time: they share one database, Redis and broker.
export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    environment: "node",
    globalSetup: ["test/helpers/globalSetup.ts"],
    setupFiles: ["test/helpers/setupEnv.ts"],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
