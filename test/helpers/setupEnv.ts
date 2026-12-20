// Loaded before every integration test file: test env first, then the
// safety check, so app modules read only local URLs when they load.
import { TEST_ENV, assertLocal } from "./env";
delete process.env.DATABASE_URL_PRODUCTION;
for (const [k, v] of Object.entries(TEST_ENV)) process.env[k] = v;
assertLocal();
