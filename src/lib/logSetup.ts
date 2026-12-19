// Imported FIRST by the API and every worker entry file, so log levels
// apply before any other module prints (step 4.6). See lib/logger.ts.
import { installConsoleLevels } from "./logger";

installConsoleLevels();
