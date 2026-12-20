// =================================================================
// lib/shutdown.ts: graceful shutdown on SIGTERM/SIGINT (step 6.2).
//
// Before: every process did process.exit(0) on SIGTERM, cutting queue
// handlers and HTTP requests mid-way on every deploy. Now each process
// lists its shutdown steps; they run in order, each bounded by one
// deadline (SHUTDOWN_GRACE_SEC, default 25 s), then the process exits.
// =================================================================
import type { Server } from "http";

export const SHUTDOWN_GRACE_MS = Math.max(1, Number(process.env.SHUTDOWN_GRACE_SEC) || 25) * 1000;

let shuttingDown = false;
/** True once SIGTERM/SIGINT arrived; /ready turns 503 so no new traffic is sent. */
export const isShuttingDown = () => shuttingDown;

/** One step: gets the deadline (epoch ms) it must finish by. */
export type ShutdownStep = [label: string, run: (deadline: number) => unknown | Promise<unknown>];

export function installShutdown(name: string, steps: ShutdownStep[]) {
  const handler = async (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      if (signal === "SIGINT") process.exit(1); // second Ctrl-C: stop now
      console.warn(`${signal} again: still shutting down ${name}`);
      return;
    }
    shuttingDown = true;
    const started = Date.now();
    const deadline = started + SHUTDOWN_GRACE_MS;
    console.info(`${signal} received: shutting down ${name} (waiting up to ${SHUTDOWN_GRACE_MS / 1000}s for work in progress)`);
    // Last resort if a step hangs past its deadline.
    setTimeout(() => {
      console.error(`${name}: shutdown did not finish in time, exiting`);
      process.exit(1);
    }, SHUTDOWN_GRACE_MS + 5_000).unref();

    for (const [label, run] of steps) {
      try {
        await run(deadline);
      } catch (err: any) {
        console.error(`Shutdown step "${label}" failed:`, err?.message ?? err);
      }
    }
    console.info(`${name} stopped cleanly in ${Date.now() - started} ms`);
    process.exit(0);
  };
  process.on("SIGTERM", handler);
  process.on("SIGINT", handler);
}

/**
 * Stops accepting connections and waits for open requests to finish.
 * Idle keep-alive sockets are closed at once; anything still open at the
 * deadline is cut.
 */
export function closeHttpServer(server: Server | undefined, deadline: number): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    const tick = setInterval(() => {
      server.closeIdleConnections();
      if (Date.now() >= deadline) server.closeAllConnections();
    }, 200);
    server.close(() => {
      clearInterval(tick);
      resolve();
    });
    server.closeIdleConnections();
  });
}

/** RabbitMQ, Redis and the DB client: the connections every process holds. */
export function closeSharedClients(): ShutdownStep[] {
  return [
    ["close RabbitMQ", async () => (await import("../rabbitmq/connection/rabbitmq-connection")).rabbitMQClient.close()],
    ["close Redis", async () => (await import("./redis")).redisConfig.close()],
    ["close database", async () => (await import("./database")).database.$disconnect()],
  ];
}
