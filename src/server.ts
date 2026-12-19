import express, { Request, Response } from "express";
import cors from "cors";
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
import { searchEngine } from "./utils/similarity"; // 2. Hybrid Search Engine
import { emailRoutes } from "./routes/email";
import { analyticsRoutes } from "./routes/analytics";
import { questionBitmapRegistry } from "./services/uniqueCountService";
import { adminRedisRoutes } from "./routes/redis";
import { ensureRedisRings, isRingReady, ringStatus } from "./lib/redisBootstrap";
import { questionBitMapRedisclient, questionRedisclient } from "./lib/redis";
import { chapterWiseRoutes } from "./routes/chapterWise";
import { userRoutes } from "./routes/user";
import { bookMarkedRoutes } from "./routes/bookMarked";
import { notificationRoutes } from "./routes/notification";
import { bannerRoutes } from "./routes/banner";
import { emailRepositories } from "./repositories/email.db";
import { database } from "./lib/database";
import { httpMetricsMiddleware, metricsHandler, METRICS_PATH, startMetricsLogger } from "./lib/metrics";

const app = express();
export const port = process.env.PORT || PORT || "10000";
startMetricsLogger("api");

// ==========================================
// 1. MIDDLEWARES
// ==========================================
// Behind Railway's proxy: take the client IP from X-Forwarded-For, so the
// IP-keyed rate limiting on unauthenticated routes isn't one global bucket.
app.set("trust proxy", 1);
app.use(httpMetricsMiddleware);
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use(cookieParser());
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      callback(null, true);
    },
    credentials: true,
    optionsSuccessStatus: 200,
  }),
);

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
    authRedis: isRingReady("auth"),
    dashboardRedis: isRingReady("dashboard"),
    rabbitmq: rabbitMQClient.isConnected(),
  };
  const ready = Object.values(checks).every(Boolean);
  res.status(ready ? 200 : 503).json({
    ready,
    checks,
    info: {
      authRing: ringStatus("auth"),
      dashboardRing: ringStatus("dashboard"),
      bitmapRedis: questionBitMapRedisclient.isReady,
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

// --- SEARCH API (For Frontend Autocomplete) ---
app.post(
  "/api/search/chapter",
  async (req: Request, res: Response): Promise<any> => {
    try {
      const { query } = req.body;
      if (!query) return res.status(400).json({ error: "Query is required" });

      const results = await searchEngine.findChapter(query);

      return res.json({
        success: true,
        matches: results.map((r) => ({
          chapterName: r.name,
          subject: r.subject,
          chapterSlug: r.slug,
          confidence: r.score,
          details: r.matchDetails,
        })),
      });
    } catch (error) {
      console.error("Search failed:", error);
      return res.json({ error: "Internal Server Error" });
    }
  },
);

// ==========================================
// 4. SERVER STARTUP & PORT BINDING
// ==========================================
// Bind to port immediately so Render health checks pass without timing out
app.listen(Number(port), "0.0.0.0", () => {
  console.log(`   API Server is running on port ${port}`);
});

const initializeServices = async () => {
  // Redis rings first and independently: OTP, streaks, caches and rate limits
  // depend on them, and the RabbitMQ connect below can block for minutes while
  // it retries. Keeps retrying (backoff up to 30 s) until Redis is reachable.
  ensureRedisRings(["auth", "dashboard"]).catch((err) =>
    console.error("[redis] Ring bootstrap stopped:", err?.message ?? err),
  );

  try {
    console.log("Connecting to RabbitMQ...");
    await rabbitMQClient.connect();

    console.log("Loading Question Bitmap Registry...");
    await questionBitmapRegistry.load();
     
    console.log("Connecting the database..."); 
    await database ; 
    
    console.log("Connected With Database Successfully...");

    
    console.log("Initializing Email Repositories...");
    await emailRepositories.sendingEmail();

    console.log(`   - Search Engine: Ready`);
    console.log(`   - Streak Cron:   Active (00:05 AM)`);
  } catch (error) {
    console.error("Error during background service initialization:", error);
  }
};

initializeServices();