// Integration tests: check the stack is up and apply every migration once.
import { execSync } from "child_process";
import { assertLocal, testEnv } from "./env";

export default async function setup() {
  const env = testEnv();
  assertLocal(env);
  try {
    execSync("npx prisma migrate deploy", { env, stdio: "pipe" });
  } catch (e: any) {
    const msg = String(e.stderr ?? e.stdout ?? e.message);
    throw new Error(
      `Could not apply migrations to the test DB. Is the test stack up?\n` +
        `  docker compose -f docker-compose.test.yml up -d --wait\n\n${msg.slice(-1500)}`,
    );
  }
}
