import "./lib/logSetup"; // must stay first (step 4.6)
import express, { Request, Response } from "express";
import cors from "cors";
import { corsOptions } from "./config/cors";
import cookieParser from "cookie-parser";
import { PORT } from "./config/env";
import ApiResponse from "./utils/ApiResponse";

// --- ROUTES ---
import { authRoutes } from "./routes/auth";
import { subjectRoutes } from "./routes/subject";
import { examRoutes } from "./routes/exam";
import { chapterRoutes } from "./routes/chapter";
import { paperRoutes } from "./routes/paper";
import { questionRoutes } from "./routes/question";
import { testStatusRoutes } from "./routes/testStatus";

// --- SERVICES & JOBS ---
import { rabbitMQClient } from "./rabbitmq/connection/rabbitmq-connection";
import { searchRoutes } from "./routes/search";
import { emailRoutes } from "./routes/email";
import { analyticsRoutes } from "./routes/analytics";
import { questionBitmapRegistry } from "./services/uniqueCountService";
import { adminRedisRoutes } from "./routes/redis";
import { isRedisReady, waitForRedis } from "./lib/redisBootstrap";
import { questionRedisclient } from "./lib/redis";
import { chapterWiseRoutes } from "./routes/chapterWise";
import { userRoutes } from "./routes/user";
import { bookMarkedRoutes } from "./routes/bookMarked";
import { notificationRoutes } from "./routes/notification";
import { bannerRoutes } from "./routes/banner";
import { adminRoutes } from "./routes/admin";
import { database } from "./lib/database";
import { httpMetricsMiddleware, metricsHandler, METRICS_PATH, startMetricsLogger } from "./lib/metrics";
import { bodyParsers, bodyErrorHandler, securityHeaders } from "./middlewares/security";
import { assertEncryptionKey } from "./utils/encryption";
import { closeHttpServer, closeSharedClients, installShutdown, isShuttingDown } from "./lib/shutdown";
import { expressErrorHandler, flushErrorTracking, initErrorTracking } from "./lib/errorTracking";

// Step 8.3: Sentry, only when SENTRY_DSN is set.
initErrorTracking("api");

// Refuse to start without the response-encryption key (step 2.7).
try {
  assertEncryptionKey();
} catch (err: any) {
  console.error(`FATAL: ${err.message} Set ENCRYPTION_KEY (32 characters, same as the frontend's NEXT_PUBLIC_ENCRYPTION_KEY).`);
  process.exit(1);
}

const app = express();
export const port = process.env.PORT || PORT || "10000";
startMetricsLogger("api");

// ==========================================
// 1. MIDDLEWARES
// ==========================================
// Behind Railway's proxy: take the client IP from X-Forwarded-For, so the
// IP-keyed rate limiting on unauthenticated routes isn't one global bucket.
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(httpMetricsMiddleware);
app.use(securityHeaders);
// 1 MB bodies, except question uploads (50 MB, after the Developer check).
app.use(bodyParsers);
app.use(bodyErrorHandler);
app.use(cookieParser());
// Only our own websites may call the API from a browser (step 2.2).
app.use(cors(corsOptions));

// ==========================================
// 2. HEALTH CHECK
// ==========================================
// Liveness: the process is up. Always 200 so the platform never restarts
// a healthy process just because a dependency is slow.
app.use("/health", function (req: Request, res: Response) {
  res.status(200).json(new ApiResponse("Server is running good", "ok"));
});

// Readiness: 503 until the dependencies that logins and autosaves need are
// connected. Point the platform's deploy health check here, so a new deploy
// only gets traffic once Redis + RabbitMQ are up.
app.get("/ready", function (req: Request, res: Response) {
  const checks = {
    redis: isRedisReady(),
    rabbitmq: rabbitMQClient.isConnected(),
    notShuttingDown: !isShuttingDown(),
  };
  const ready = Object.values(checks).every(Boolean);
  res.status(ready ? 200 : 503).json({
    ready,
    checks,
    info: {
      questionsRedis: questionRedisclient.isReady,
    },
  });
});

// Baseline metrics (step 0.2). Off unless METRICS_TOKEN is set.
app.get(METRICS_PATH, metricsHandler);

// ==========================================
// 3. API ROUTES
// ==========================================
app.use("/api/auth", authRoutes);
app.use("/api/subject", subjectRoutes);
app.use("/api/exam", examRoutes);
app.use("/api/chapter", chapterRoutes);
app.use("/api/paper", paperRoutes);
app.use("/api/question", questionRoutes);
app.use("/api/testStatus", testStatusRoutes);
app.use("/api/email", emailRoutes);
app.use("/api/analytics", analyticsRoutes);
app.use("/api/redis", adminRedisRoutes);
app.use("/api/chapterWise", chapterWiseRoutes); 
app.use("/api/user", userRoutes); 
app.use("/api/bookMarked", bookMarkedRoutes);
app.use("/api/notification", notificationRoutes); 
app.use("/api/banner", bannerRoutes); 
app.use("/api/admin", adminRoutes);

// --- SEARCH API (For Frontend Autocomplete) ---
app.use("/api/search", searchRoutes);
// Oversized uploads on the question routes: clean 413 JSON (step 2.7).
app.use(bodyErrorHandler);
// Anything a route didn't handle: logged (→ Sentry) and a JSON 500 (step 8.3).
app.use(expressErrorHandler);

// ==========================================
// 4. SERVER STARTUP & PORT BINDING
// ==========================================
// Bind to port immediately so Render health checks pass without timing out
const server = app.listen(Number(port), "0.0.0.0", () => {
  console.info(`   API Server is running on port ${port}`);
});

// Graceful shutdown (step 6.2): /ready turns 503, open requests finish
// (up to SHUTDOWN_GRACE_SEC), then connections close.
installShutdown("API", [
  ["finish open requests", (deadline) => closeHttpServer(server, deadline)],
  ["send error reports", () => flushErrorTracking()],
  ...closeSharedClients(),
]);

const initializeServices = async () => {
  // Redis connects on its own (lib/redis.ts, retries until reachable);
  // /ready reports it. This only logs while it is still down.
  waitForRedis().catch((err) =>
    console.error("[redis] startup wait stopped:", err?.message ?? err),
  );

  try {
    console.info("Connecting to RabbitMQ...");
    await rabbitMQClient.connect();

    console.info("Loading Question Bitmap Registry...");
    await questionBitmapRegistry.load();
     
    console.info("Connecting the database..."); 
    await database ; 
    
    console.info("Connected With Database Successfully...");

    

    console.info(`   - Search Engine: Ready`);
    console.info(`   - Streak Cron:   Active (00:05 AM)`);
  } catch (error) {
    console.error("Error during background service initialization:", error);
  }
};

initializeServices();