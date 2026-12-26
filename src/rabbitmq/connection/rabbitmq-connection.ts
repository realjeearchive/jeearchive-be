import client, { Connection, Channel } from "amqplib";
import { RABBITMQ_CONNECTION } from "../../config/env";
import ApiError from "../../utils/ApiError";
import { metrics } from "../../lib/metrics";
import { randomUUID } from "crypto";
import { ALL_QUEUES, assertTopology } from "../topology";

const PUBLISH_CONFIRM_TIMEOUT_MS = 10_000;

// Counts publishes, deliveries, acks and nacks (nack = message dropped)
// and time from delivery to ack, labelled by routing key. Step 0.2 baseline.
function instrumentChannel(channel: any) {
  const deliveredAt = new WeakMap<object, number>();

  const publish = channel.publish.bind(channel);
  channel.publish = (exchange: string, routingKey: string, content: Buffer, options?: any, cb?: any) => {
    const ok = publish(exchange, routingKey, content, options, cb);
    metrics.inc(`mq.publish.${routingKey}`);
    metrics.inc("mq.publishBytes", content?.length ?? 0);
    if (ok === false) metrics.inc(`mq.publishBufferFull.${routingKey}`);
    return ok;
  };

  const consume = channel.consume.bind(channel);
  channel.consume = (queue: string, onMessage: (msg: any) => any, options?: any) =>
    consume(
      queue,
      (msg: any) => {
        if (msg) {
          deliveredAt.set(msg, Date.now());
          metrics.inc(`mq.delivered.${queue}`);
          if (msg.fields?.redelivered) metrics.inc(`mq.redelivered.${queue}`);
        }
        return onMessage(msg);
      },
      options,
    );

  const settle = (kind: "ack" | "nack", msg: any) => {
    const key = msg?.fields?.routingKey ?? "unknown";
    metrics.inc(`mq.${kind}.${key}`);
    const t = msg ? deliveredAt.get(msg) : undefined;
    if (t !== undefined) metrics.recordHttp(`MQ ${key}`, kind === "ack" ? 200 : 500, Date.now() - t);
  };

  const ack = channel.ack.bind(channel);
  channel.ack = (msg: any, ...rest: any[]) => {
    settle("ack", msg);
    return ack(msg, ...rest);
  };

  const nack = channel.nack.bind(channel);
  channel.nack = (msg: any, ...rest: any[]) => {
    settle("nack", msg);
    return nack(msg, ...rest);
  };
}

class RabbitMQClient {
  private connection: any = null;
  private channel: any = null;
  private connected: boolean = false;
  private hasConnectedOnce: boolean = false;
  private reconnectAttempts: number = 0;
  private reconnecting: boolean = false; // 🔒 Lock flag
  private exitOnFailure: boolean = false;
  private closing: boolean = false; // set by close(): no more reconnects
  private reconnectListeners: Array<() => Promise<void>> = [];
  private readonly MAX_RECONNECT_ATTEMPTS = 10;
  private readonly RECONNECT_DELAY_MS = 5000;

  isConnected(): boolean {
    return this.connected && this.channel !== null;
  }

  setExitOnFailure(enabled: boolean): void {
    this.exitOnFailure = enabled;
  }

  onReconnect(listener: () => Promise<void>): void {
    if (!this.reconnectListeners.includes(listener)) {
      this.reconnectListeners.push(listener);
    }
  }

  forceReconnect(): void {
    this.handleDisconnect();
  }

  async connect() {
    if (this.connected && this.channel) return;
    if (this.closing) throw new Error("RabbitMQ client is closed (shutting down)");

    try {
      console.info(`Connecting to RabbitMQ... (Attempt ${this.reconnectAttempts + 1})`);

      if (!RABBITMQ_CONNECTION) {
        throw new Error("FATAL: RABBITMQ_CONNECTION is undefined. Check .env.dev loading.");
      }

      this.connection = await client.connect(RABBITMQ_CONNECTION);
      // Confirm channel: the broker acknowledges every publish (see publish()).
      this.channel = await this.connection.createConfirmChannel();
      instrumentChannel(this.channel);
      // Declare exchanges/queues/bindings once per connection (step 1.3).
      await assertTopology(this.connection, this.channel);
      this.connected = true;
      this.reconnecting = false;
      this.reconnectAttempts = 0;
      console.info("RabbitMQ Connected Successfully");

      const currentConnection = this.connection;
      const currentChannel = this.channel;

      currentConnection.on("error", (err: Error) => {
        console.error("RabbitMQ Connection Error:", err.message);
        if (this.connection === currentConnection) {
          this.handleDisconnect();
        }
      });

      currentConnection.on("close", () => {
        console.warn("RabbitMQ Connection Closed. Triggering reconnect...");
        if (this.connection === currentConnection) {
          this.handleDisconnect();
        }
      });

      currentChannel.on("error", (err: Error) => {
        console.error("RabbitMQ Channel Error:", err.message);
        if (this.channel === currentChannel) {
          this.handleDisconnect();
        }
      });

      currentChannel.on("close", () => {
        console.warn("RabbitMQ Channel Closed. Triggering reconnect...");
        if (this.channel === currentChannel) {
          this.handleDisconnect();
        }
      });

      if (this.hasConnectedOnce && this.reconnectListeners.length > 0) {
        console.info(`Re-registering ${this.reconnectListeners.length} RabbitMQ consumer(s)...`);
        for (const listener of this.reconnectListeners) {
          try {
            await listener();
          } catch (err: any) {
            console.error("Failed to re-register RabbitMQ consumer after reconnect:", err?.message || err);
            this.handleDisconnect();
            return;
          }
        }
      }

      this.hasConnectedOnce = true;

    } catch (error: any) {
      console.error("RabbitMQ Connection Failed:", error.message);
      // Don't leak a half-set-up connection (e.g. topology failed).
      const stale = this.connection;
      if (stale) {
        this.connection = null;
        stale.close().catch(() => {});
      }
      this.connected = false;
      this.channel = null;
      this.connection = null;
      this.reconnecting = true;
      await this.scheduleReconnect();
    }
  }

  private handleDisconnect() {
    // Prevent multiple simultaneous reconnect loops
    if (this.reconnecting || this.closing) return;

    this.connected = false;
    this.channel = null;
    this.connection = null;
    this.reconnecting = true;
    this.scheduleReconnect();
  }

  private async scheduleReconnect() {
    if (this.closing) {
      this.reconnecting = false;
      return;
    }
    if (this.reconnectAttempts >= this.MAX_RECONNECT_ATTEMPTS) {
      console.error(`Max reconnect attempts (${this.MAX_RECONNECT_ATTEMPTS}) reached. Giving up.`);
      this.reconnecting = false;
      if (this.exitOnFailure) {
        console.error("Exiting worker process so process manager can restart it...");
        process.exit(1);
      }
      return;
    }

    this.reconnectAttempts++;
    const delay = this.RECONNECT_DELAY_MS * this.reconnectAttempts;
    console.info(`Reconnecting in ${delay / 1000}s... (Attempt ${this.reconnectAttempts}/${this.MAX_RECONNECT_ATTEMPTS})`);

    await new Promise((resolve) => setTimeout(resolve, delay));
    await this.connect();
  }

  /**
   * Graceful shutdown (step 6.2): closes the channel and connection without
   * reconnecting. Messages still unacked go back to their queue.
   */
  async close(): Promise<void> {
    this.closing = true;
    this.exitOnFailure = false;
    const channel = this.channel;
    const connection = this.connection;
    this.connected = false;
    this.channel = null;
    this.connection = null;
    try {
      await channel?.close();
    } catch {}
    try {
      await connection?.close();
    } catch {}
  }

  // Message/consumer counts per queue. Each check uses its own short-lived
  // channel because checkQueue on a missing queue closes the channel (404).
  async queueStats(): Promise<Record<string, unknown>> {
    if (!this.connection || !this.connected) return { error: "not connected" };
    const out: Record<string, unknown> = {};
    for (const queue of ALL_QUEUES) {
      let ch: any = null;
      try {
        ch = await this.connection.createChannel();
        ch.on("error", () => {});
        const q = await ch.checkQueue(queue);
        out[queue] = { messages: q.messageCount, consumers: q.consumerCount };
      } catch {
        out[queue] = "missing";
        ch = null;
      } finally {
        if (ch) await ch.close().catch(() => {});
      }
    }
    return out;
  }

  /**
   * Publishes and waits until RabbitMQ confirms it has stored the message
   * (persistent, on a confirm channel). Rejects on nack, channel close or
   * after 10 s, so callers can report failure instead of a false "saved".
   */
  async publish(
    exchange: string,
    routingKey: string,
    body: unknown,
    options: { headers?: Record<string, unknown> } = {},
  ): Promise<void> {
    const channel: any = await this.getChannel();
    const content = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`RabbitMQ publish confirm timeout (${routingKey})`)),
        PUBLISH_CONFIRM_TIMEOUT_MS,
      );
      try {
        channel.publish(
          exchange,
          routingKey,
          content,
          {
            persistent: true,
            contentType: "application/json",
            messageId: randomUUID(),
            ...options,
            headers: { "x-published-at": Date.now(), ...(options.headers ?? {}) },
          },
          (err: any) => {
            clearTimeout(timer);
            if (err) {
              metrics.inc(`mq.publishNacked.${routingKey}`);
              reject(err instanceof Error ? err : new Error(`RabbitMQ nacked publish (${routingKey})`));
            } else resolve();
          },
        );
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /**
   * Runs `fn` on a short-lived channel of its own, then closes it. For
   * reading queues by hand (the admin's failed jobs): messages taken with
   * get() and not acked go back to their queue when the channel closes.
   * Fails at once when not connected (no waiting for a reconnect).
   */
  async withChannel<T>(fn: (channel: Channel) => Promise<T>): Promise<T> {
    if (!this.isConnected() || !this.connection) throw new Error("RabbitMQ is not connected");
    const channel: Channel = await this.connection.createChannel();
    channel.on("error", () => {}); // a 404 on a missing queue closes only this channel
    try {
      return await fn(channel);
    } finally {
      await channel.close().catch(() => {});
    }
  }

  async getChannel(): Promise<Channel> {
    // If reconnection is in progress, wait until it resolves
    if (this.reconnecting) {
      console.info("Waiting for RabbitMQ reconnection...");
      await this.waitForReconnection();
    }

    if (!this.channel || !this.connected) {
      await this.connect();
    }

    return this.channel as Channel;
  }

  // Polls until reconnection is done or channel is available
  private waitForReconnection(): Promise<void> {
    return new Promise((resolve, reject) => {
      const interval = setInterval(() => {
        if (this.connected && this.channel) {
          clearInterval(interval);
          resolve();
        } else if (!this.reconnecting && (!this.connected || !this.channel)) {
          // Reconnection gave up
          clearInterval(interval);
          reject(new ApiError("RabbitMQ is unavailable after reconnection attempts", new Error("Reconnection failed")));
        }
      }, 500);
    });
  }
}

export const rabbitMQClient = new RabbitMQClient();
metrics.registerQueueStats(() => rabbitMQClient.queueStats());