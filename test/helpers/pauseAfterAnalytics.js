// Test-only preload for the worker (step 8.1): after analytics are committed,
// wait PAUSE_AFTER_ANALYTICS_MS before the message is acknowledged, so the
// test can kill the worker at the worst moment (DB written, message not acked).
const path = require("path");
const { analytics } = require(path.resolve(__dirname, "../../src/repositories/analytics.db"));
const ms = Number(process.env.PAUSE_AFTER_ANALYTICS_MS || 0);
const orig = analytics.persistTestAnalytics.bind(analytics);
analytics.persistTestAnalytics = async (...args) => {
  const r = await orig(...args);
  console.log("[test] analytics committed, pausing before ack");
  await new Promise((res) => setTimeout(res, ms));
  return r;
};
