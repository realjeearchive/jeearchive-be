import { PrismaTiDBCloud } from '@tidbcloud/prisma-adapter';
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "@prisma/client";
import { DATABASE_URL, DATABASE_URL_PRODUCTION } from "../config/env";
import { metrics } from "./metrics";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

// =================================================================
// DB driver (step 6.4). DB_DRIVER picks how queries reach TiDB:
//   http (default)  @tidbcloud/prisma-adapter: one HTTPS request per query.
//                   Made for serverless; what production has always used.
//   tcp             @prisma/adapter-mariadb: a pool of MySQL connections over
//                   TLS (DB_POOL_SIZE, default 10). For long-running hosts.
// Both record the same per-query metrics ([metrics] db.*), so the two can
// be compared by flipping DB_DRIVER on staging. Switch only if DB p95 is
// still high with http.
// =================================================================
export type DbDriver = "http" | "tcp";

export function dbDriver(raw = process.env.DB_DRIVER): DbDriver {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "http") return "http";
  if (v === "tcp") return "tcp";
  throw new Error(`DB_DRIVER must be "http" or "tcp" (got "${raw}")`);
}

function connectionUrl(): string {
  const url = DATABASE_URL_PRODUCTION || DATABASE_URL;
  if (!url) {
    throw new Error('Missing required environment variable: "DATABASE_URL_PRODUCTION" or "DATABASE_URL"');
  }
  return url;
}

/** Pool settings for the tcp driver, from the same mysql:// URL. */
export function tcpPoolConfig(url: string, poolSize = Number(process.env.DB_POOL_SIZE) || 10) {
  const u = new URL(url);
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(u.hostname);
  // TiDB Cloud only accepts TLS. Off for a local DB or with ?ssl=false.
  const tls = !local && u.searchParams.get("ssl") !== "false";
  return {
    host: u.hostname,
    port: Number(u.port) || (local ? 3306 : 4000),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    database: decodeURIComponent(u.pathname.replace(/^\//, "")),
    connectionLimit: poolSize,
    connectTimeout: 10_000,
    ...(tls ? { ssl: { rejectUnauthorized: true, minVersion: "TLSv1.2" as const } } : {}),
  };
}

type Queryable = {
  queryRaw(q: { sql: string }): Promise<{ rows: unknown[] }>;
  executeRaw(q: { sql: string }): Promise<number>;
};

/** Times every query of a queryable (pool or transaction) into metrics. */
function instrumentQueryable<T extends Queryable>(target: T): T {
  const queryRaw = target.queryRaw.bind(target);
  const executeRaw = target.executeRaw.bind(target);
  target.queryRaw = async (q) => {
    const started = performance.now();
    try {
      const r = await queryRaw(q);
      metrics.recordDbCall(q.sql, performance.now() - started, 0, true);
      return r;
    } catch (err) {
      metrics.recordDbCall(q.sql, performance.now() - started, 0, false);
      throw err;
    }
  };
  target.executeRaw = async (q) => {
    const started = performance.now();
    try {
      const n = await executeRaw(q);
      metrics.recordDbCall(q.sql, performance.now() - started, n, true);
      return n;
    } catch (err) {
      metrics.recordDbCall(q.sql, performance.now() - started, 0, false);
      throw err;
    }
  };
  return target;
}

function createTcpAdapter() {
  const factory = new PrismaMariaDb(tcpPoolConfig(connectionUrl()));
  const connect = factory.connect.bind(factory);
  factory.connect = async () => {
    const adapter: any = instrumentQueryable((await connect()) as any);
    const startTransaction = adapter.startTransaction.bind(adapter);
    adapter.startTransaction = async (...args: any[]) => instrumentQueryable(await startTransaction(...args));
    return adapter;
  };
  return factory;
}

function createTiDbAdapter() {
  const connectionUrl = DATABASE_URL_PRODUCTION || DATABASE_URL;

  if (!connectionUrl) {
    throw new Error('Missing required environment variable: "DATABASE_URL_PRODUCTION" or "DATABASE_URL"');
  }

  // Still needed (checked in step 6.4): 6.17.0 is the adapter's latest release
  // and it is built for Prisma 6; it hands Prisma 7 JSON columns as objects.
  // This fetch interceptor prevents Prisma Engine from crashing on JSON columns.
  // The TiDB Serverless API returns JSON columns with type="JSON", which causes
  // the JS driver to parse them into objects. The Prisma Engine expects a string.
  // By replacing "JSON" with "VARCHAR" in the response, we force the driver to 
  // return a string, which Prisma Engine can safely accept and then parse itself!
  //
  // It also records metrics (step 0.2): every call here is one DB round trip.
  const customFetch = async (url: string, options: any) => {
    const sql = sqlFromBody(options?.body);
    let lastError: any;
    for (let attempt = 0; attempt < 3; attempt++) {
      const started = performance.now();
      try {
        const res = await fetch(url, options);
        let text = await res.text();
        metrics.recordDbCall(sql, performance.now() - started, rowsAffectedFromBody(text), res.ok);
        text = text.replace(/"type":"JSON"/g, '"type":"VARCHAR"');
        return new Response(text, {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        });
      } catch (err: any) {
        lastError = err;
        const isNetworkErr =
          err?.code === "UND_ERR_CONNECT_TIMEOUT" ||
          err?.code === "ECONNRESET" ||
          err?.name === "ConnectTimeoutError" ||
          err?.message?.includes("fetch failed");
        metrics.recordDbCall(sql, performance.now() - started, 0, false);
        if (isNetworkErr && attempt < 2) {
          metrics.recordDbRetry();
          await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  };

  return new PrismaTiDBCloud({ url: connectionUrl, fetch: customFetch } as any);
}

// The TiDB HTTP driver sends {"query":"<sql>"} as the request body.
function sqlFromBody(body: unknown): string {
  if (typeof body !== "string") return "";
  try {
    return String(JSON.parse(body)?.query ?? "");
  } catch {
    return "";
  }
}

// Cheap scan for "rowsAffected":N without parsing the whole (possibly large) result.
function rowsAffectedFromBody(text: string): number {
  const m = /"rowsAffected":\s*(\d+)/.exec(text);
  return m ? Number(m[1]) : 0;
}

class Database {
  private static instance: PrismaClient | null = null;

  public static getClient(): PrismaClient {
    if (this.instance) {
      return this.instance;
    }

    const driver = dbDriver();
    this.instance = new PrismaClient({ adapter: driver === "tcp" ? createTcpAdapter() : createTiDbAdapter() });
    if (driver === "tcp") console.info(`Database: tcp driver (pool of ${tcpPoolConfig(connectionUrl()).connectionLimit})`);
    
    return this.instance;
  }
}

export const database = globalForPrisma.prisma || Database.getClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = database;
