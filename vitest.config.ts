import { defineConfig } from "vitest/config";

// Unit tests: no database, Redis or RabbitMQ needed (step 8.1).
export default defineConfig({
  test: {
    include: ["test/unit/**/*.test.ts"],
    environment: "node",
  },
});
