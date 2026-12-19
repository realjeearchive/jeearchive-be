// =================================================================
// lib/metrics.ts
// Lightweight in-process metrics for the baseline (plan step 0.2).
//
// Counts what we want to reduce later: DB round trips and row writes,
// HTTP latency/error rates per route, RabbitMQ publishes/acks/drops,
// plus process memory and event-loop delay. No external services.
//
// Two registries are kept:
//   - total:  since process start (or last ?reset=1 on the endpoint)
//   - window: since the last periodic log line (reset after each log)
//
// This module must stay dependency-free (it is imported by lib/database.ts).
// =================================================================

import { logRequest } from "./logger";
import { monitorEventLoopDelay } from "perf_hooks";
import type { Request, Response, NextFunction } from "express";

// Upper bounds (ms) of latency buckets; the last bucket is "slower than all".
const BUCKETS_MS = [25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];

class Timing {
  count = 0;
  totalMs = 0;
  maxMs = 0;
  buckets = new Array<number>(BUCKETS_MS.length + 1).fill(0);

  record(ms: number) {
    this.count++;
    this.totalMs += ms;
    if (ms > this.maxMs) this.maxMs = ms;
    let i = BUCKETS_MS.findIndex((b) => ms <= b);
    if (i === -1) i = BUCKETS_MS.length;
    this.buckets[i]++;
  }

  // Upper bound of the bucket containing the given percentile.
  private percentile(p: number): number | string {
    if (this.count === 0) return 0;
    const target = Math.ceil(this.count * p);
    let seen = 0;
    for (let i = 0; i < this.buckets.length; i++) {
      seen += this.buckets[i];
      if (seen >= target) return i < BUCKETS_MS.length ? BUCKETS_MS[i] : `>${BUCKETS_MS[BUCKETS_MS.length - 1]}`;
    }
    return 0;
  }

  toJSON() {
    return {
      count: this.count,
      avgMs: this.count ? Math.round(this.totalMs / this.count) : 0,
      p50Ms: this.percentile(0.5),
      p95Ms: this.percentile(0.95),
      maxMs: Math.round(this.maxMs),
    };
  }
}

type SqlKind = "select" | "insert" | "update" | "delete" | "begin" | "commit" | "rollback" | "other";

class DbStats {
  calls = 0;
  errors = 0;
  networkRetries = 0;
  rowsWritten = 0; // sum of rowsAffected for insert/update/delete
  byKind: Record<string, { timing: Timing; rowsAffected: number }> = {};

  record(kind: SqlKind, ms: number, rowsAffected: number, ok: boolean) {
    this.calls++;
    if (!ok) this.errors++;
    const k = (this.byKind[kind] ??= { timing: new Timing(), rowsAffected: 0 });
    k.timing.record(ms);
    k.rowsAffected += rowsAffected;
    if (kind === "insert" || kind === "update" || kind === "delete") this.rowsWritten += rowsAffected;
  }

  toJSON() {
    const byKind: Record<string, unknown> = {};
    for (const [kind, v] of Object.entries(this.byKind)) {
      byKind[kind] = { ...v.timing.toJSON(), rowsAffected: v.rowsAffected };
    }
    return {
      calls: this.calls,
      errors: this.errors,
      networkRetries: this.networkRetries,
      rowsWritten: this.rowsWritten,
      byKind,
    };
  }
}

class RouteStats {
  timing = new Timing();
  s2xx = 0;
  s3xx = 0;
  s4xx = 0;
  s429 = 0;
  s5xx = 0;

  record(status: number, ms: number) {
    this.timing.record(ms);
    if (status === 429) this.s429++;
    if (status >= 500) this.s5xx++;
    else if (status >= 400) this.s4xx++;
    else if (status >= 300) this.s3xx++;
    else this.s2xx++;
  }

  toJSON() {
    return { ...this.timing.toJSON(), s2xx: this.s2xx, s4xx: this.s4xx, s429: this.s429, s5xx: this.s5xx };
  }
}

class Registry {
  startedAt = new Date();
  http = new Map<string, RouteStats>();
  db = new DbStats();
  counters = new Map<string, number>();

  inc(name: string, n = 1) {
    this.counters.set(name, (this.counters.get(name) ?? 0) + n);
  }

  toJSON() {
    const http = [...this.http.entries()]
      .sort((a, b) => b[1].timing.count - a[1].timing.count)
      .map(([route, s]) => ({ route, ...s.toJSON() }));
    const counters = Object.fromEntries([...this.counters.entries()].sort());
    return {
      since: this.startedAt.toISOString(),
      seconds: Math.round((Date.now() - this.startedAt.getTime()) / 1000),
      db: this.db.toJSON(),
      http,
      counters,
    };
  }
}

// ── Public API ─────────────────────────────────────────────────────

let total = new Registry();
let window = new Registry();
let role = "unknown";

const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();

// Clients registered for deep stats (Redis INFO, queue depths).
type RedisLike = { isReady?: boolean; info: (section?: string) => Promise<string> };
const redisClients = new Map<string, RedisLike>();
type QueueStatsFn = () => Promise<Record<string, unknown>>;
let queueStatsFn: QueueStatsFn | null = null;

function classifySql(sql: string): SqlKind {
  const m = /^\s*(?:\/\*.*?\*\/\s*)*(\w+)/s.exec(sql);
  const word = (m?.[1] ?? "").toLowerCase();
  switch (word) {
    case "select":
    case "with":
    case "show":
      return "select";
    case "insert":
    case "replace":
      return "insert";
    case "update":
      return "update";
    case "delete":
      return "delete";
    case "begin":
    case "start":
      return "begin";
    case "commit":
      return "commit";
    case "rollback":
      return "rollback";
    default:
      return "other";
  }
}

export const metrics = {
  setRole(name: string) {
    role = name;
  },

  inc(name: string, n = 1) {
    total.inc(name, n);
    window.inc(name, n);
  },

  // Called by the TiDB fetch wrapper for every HTTP round trip to the DB.
  recordDbCall(sql: string, ms: number, rowsAffected: number, ok: boolean) {
    const kind = classifySql(sql);
    total.db.record(kind, ms, rowsAffected, ok);
    window.db.record(kind, ms, rowsAffected, ok);
  },

  recordDbRetry() {
    total.db.networkRetries++;
    window.db.networkRetries++;
  },

  recordHttp(route: string, status: number, ms: number) {
    for (const reg of [total, window]) {
      let s = reg.http.get(route);
      if (!s) {
        s = new RouteStats();
        reg.http.set(route, s);
      }
      s.record(status, ms);
    }
  },

  registerRedis(name: string, client: RedisLike) {
    redisClients.set(name, client);
  },

  registerQueueStats(fn: QueueStatsFn) {
    queueStatsFn = fn;
  },

  processInfo() {
    const mem = process.memoryUsage();
    const mb = (n: number) => Math.round(n / 1024 / 1024);
    return {
      role,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      rssMb: mb(mem.rss),
      heapUsedMb: mb(mem.heapUsed),
      eventLoopDelayMs: {
        p50: Math.round(loopDelay.percentile(50) / 1e6),
        p99: Math.round(loopDelay.percentile(99) / 1e6),
        max: Math.round(loopDelay.max / 1e6),
      },
    };
  },

  // Full snapshot for the endpoint. Deep stats make network calls.
  async snapshot(opts: { deep?: boolean; reset?: boolean } = {}) {
    const out: Record<string, unknown> = {
      process: this.processInfo(),
      total: total.toJSON(),
    };
    if (opts.deep) {
      out.redis = await redisInfo();
      if (queueStatsFn) {
        try {
          out.queues = await queueStatsFn();
        } catch (err: any) {
          out.queues = { error: err?.message ?? String(err) };
        }
      }
    }
    if (opts.reset) total = new Registry();
    return out;
  },

  // Window stats since the previous call; resets the window.
  takeWindow() {
    const w = window.toJSON();
    window = new Registry();
    loopDelay.reset();
    return w;
  },
};

async function redisInfo() {
  const out: Record<string, unknown> = {};
  for (const [name, client] of redisClients) {
    try {
      if (client.isReady === false) {
        out[name] = { error: "not connected" };
        continue;
      }
      const text = (await client.info("memory")) + (await client.info("stats")) + (await client.info("keyspace"));
      const pick = (key: string) => new RegExp(`^${key}:(.*)$`, "m").exec(text)?.[1]?.trim();
      out[name] = {
        usedMemory: pick("used_memory_human"),
        maxMemory: pick("maxmemory_human"),
        evictedKeys: Number(pick("evicted_keys") ?? 0),
        totalCommands: Number(pick("total_commands_processed") ?? 0),
        keyspace: (text.match(/^db\d+:.*$/gm) ?? []).join(" | "),
      };
    } catch (err: any) {
      out[name] = { error: err?.message ?? String(err) };
    }
  }
  return out;
}

// ── Express helpers ────────────────────────────────────────────────

export const METRICS_PATH = "/internal/metrics";

// Records latency + status per route template (e.g. "POST /api/testStatus/update").
export function httpMetricsMiddleware(req: Request, res: Response, next: NextFunction) {
  if (req.path === METRICS_PATH) return next();
  const start = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    const routePath = (req as any).route?.path;
    const key = routePath
      ? `${req.method} ${req.baseUrl}${routePath}`
      : `${req.method} ${req.baseUrl || "<unmatched>"}`;
    metrics.recordHttp(key, res.statusCode, ms);
    logRequest(key, res.statusCode, ms, (req as any).user); // step 4.6
  });
  next();
}

// GET /internal/metrics  (header: Authorization: Bearer <METRICS_TOKEN>)
//   ?deep=1   also include Redis INFO and RabbitMQ queue depths
//   ?reset=1  reset the "total" counters after reading
// Returns 404 when METRICS_TOKEN is not set, so it is off by default.
export async function metricsHandler(req: Request, res: Response) {
  const expected = process.env.METRICS_TOKEN;
  if (!expected) return res.status(404).end();
  const given = (req.headers["authorization"] ?? "").toString().replace(/^Bearer\s+/i, "");
  const { timingSafeEqual } = await import("crypto");
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return res.status(404).end();

  const snap = await metrics.snapshot({
    deep: req.query.deep === "1",
    reset: req.query.reset === "1",
  });
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).json(snap);
}

// Prints one compact JSON line per interval so numbers are visible in the
// hosting logs even for workers that have no public URL.
// METRICS_LOG_INTERVAL_SEC: default 900 (15 min); 0 disables.
export function startMetricsLogger(roleName: string) {
  metrics.setRole(roleName);
  const sec = Number(process.env.METRICS_LOG_INTERVAL_SEC ?? 900);
  if (!sec || sec < 10) return;
  const timer = setInterval(() => {
    const w = metrics.takeWindow();
    const line = {
      role: roleName,
      windowSec: w.seconds,
      proc: metrics.processInfo(),
      db: w.db,
      // Top 15 routes keep the line readable.
      http: w.http.slice(0, 15),
      counters: w.counters,
    };
    console.info(`[metrics] ${JSON.stringify(line)}`);
  }, sec * 1000);
  timer.unref();
}
