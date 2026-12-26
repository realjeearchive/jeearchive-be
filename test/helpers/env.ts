// Environment for integration tests (step 8.1). Every URL points at the
// local test stack (docker-compose.test.yml, or the CI service containers).
// Nothing here may ever reach a real database or broker.
const host = process.env.TEST_HOST ?? "127.0.0.1";

export const TEST_ENV: Record<string, string> = {
  NODE_ENV: "test",
  DB_DRIVER: "tcp",
  DATABASE_URL: `mysql://root:pw@${host}:33069/jee`,
  REDIS_HOST: `redis://${host}:63799`,
  QUESTION_STORE_REDIS_URL: `redis://${host}:63799`,
  RABBITMQ_CONNECTION: `amqp://guest:guest@${host}:56720`,
  ENCRYPTION_KEY: "test-encryption-key-32-bytes-ok!",
  ADMIN_2FA_KEY: "0000000000000000000000000000000000000000000000000000000000000001",
  JWT_SECRET_ACCESS_TOKEN: "test-access-secret",
  JWT_TEMP_EXPIRES_IN_ACCESS_TOKEN: "15m",
  JWT_ALGORITHM_ACCESS_TOKEN: "HS256",
  JWT_SECRET_REFERSH_TOKEN: "test-refresh-secret",
  JWT_TEMP_EXPIRES_IN_REFERSH_TOKEN: "7d",
  JWT_ALGORITHM_REFERSH_TOKEN: "HS256",
  METRICS_LOG_INTERVAL_SEC: "0",
  SHUTDOWN_GRACE_SEC: "5",
};

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|test-[a-z]+|mariadb|redis|rabbitmq)$/;

/** Throws unless every service URL is local. */
export function assertLocal(env: Record<string, string | undefined> = process.env) {
  for (const k of ["DATABASE_URL", "REDIS_HOST", "QUESTION_STORE_REDIS_URL", "RABBITMQ_CONNECTION"]) {
    const v = env[k];
    if (!v) continue;
    const h = new URL(v).hostname;
    if (!LOCAL.test(h)) throw new Error(`Refusing to run tests: ${k} points at ${h}, not the local test stack.`);
  }
  if (env.DATABASE_URL_PRODUCTION) throw new Error("Refusing to run tests: DATABASE_URL_PRODUCTION is set.");
}

/** process.env + TEST_ENV, without DATABASE_URL_PRODUCTION (for child processes). */
export function testEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...TEST_ENV, ...extra };
  delete env.DATABASE_URL_PRODUCTION;
  return env;
}
