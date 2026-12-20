// The integration tests must never touch a real database or broker (step 8.1).
import { describe, expect, it } from "vitest";
import { assertLocal, TEST_ENV, testEnv } from "../helpers/env";

describe("assertLocal", () => {
  it("accepts the test stack", () => {
    expect(() => assertLocal(TEST_ENV)).not.toThrow();
  });
  it("refuses any remote URL or a production DB variable", () => {
    expect(() => assertLocal({ ...TEST_ENV, DATABASE_URL: "mysql://u:p@gateway01.example.tidbcloud.com:4000/db" })).toThrow(/DATABASE_URL/);
    expect(() => assertLocal({ ...TEST_ENV, REDIS_HOST: "rediss://default:x@redis.example.com:6379" })).toThrow(/REDIS_HOST/);
    expect(() => assertLocal({ ...TEST_ENV, RABBITMQ_CONNECTION: "amqps://u:p@rabbit.example.com" })).toThrow(/RABBITMQ_CONNECTION/);
    expect(() => assertLocal({ ...TEST_ENV, DATABASE_URL_PRODUCTION: "mysql://x" })).toThrow(/DATABASE_URL_PRODUCTION/);
  });
  it("child processes never inherit DATABASE_URL_PRODUCTION", () => {
    process.env.DATABASE_URL_PRODUCTION = "mysql://prod";
    try {
      expect(testEnv().DATABASE_URL_PRODUCTION).toBeUndefined();
    } finally {
      delete process.env.DATABASE_URL_PRODUCTION;
    }
  });
});
