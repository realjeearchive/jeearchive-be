import { PrismaTiDBCloud } from '@tidbcloud/prisma-adapter';
import { PrismaClient } from "@prisma/client";
import { DATABASE_URL, DATABASE_URL_PRODUCTION } from "../config/env";
import { metrics } from "./metrics";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

function createTiDbAdapter() {
  const connectionUrl = DATABASE_URL_PRODUCTION || DATABASE_URL;

  if (!connectionUrl) {
    throw new Error('Missing required environment variable: "DATABASE_URL_PRODUCTION" or "DATABASE_URL"');
  }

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

    this.instance = new PrismaClient({ adapter: createTiDbAdapter() });
    
    return this.instance;
  }
}

export const database = globalForPrisma.prisma || Database.getClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = database;
