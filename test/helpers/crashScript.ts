// Child process for the error-tracking test (step 8.3): an uncaught exception.
import { initErrorTracking } from "../../src/lib/errorTracking";
initErrorTracking("worker");
setTimeout(() => {
  throw new Error("boom: uncaught in test");
}, 50);
