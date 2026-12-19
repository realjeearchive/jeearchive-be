import { createClient, RedisClientType } from "redis";
import { RedisInstanceConfig } from "../types/redis.types";
import { REDIS_PORT } from "../config/env";
import { HashRingService } from "../utils/hashRing";
import { metrics } from "./metrics";

// Hides the password in redis://user:password@host URLs before logging.
export function redactUrl(url?: string): string {
  return (url ?? "").replace(/(\/\/[^:/@]*:)[^@]*@/, "$1***@");
}

class RedisManager {
  // Dual Hash Rings
  public authRing = new HashRingService();
  public dashboardRing = new HashRingService();

  constructor() { }

  // Common Connection Logic
  private async connect(
    connectionData: RedisInstanceConfig,
  ): Promise<RedisClientType> {
    try {
      let clientOptions: any = {
        pingInterval: 1000 * 60 * 4 // 4 minutes
      };
      if (connectionData.type === 2) {
        clientOptions.url = connectionData.url;
      } else {
        clientOptions.socket = {
          host: connectionData.host,
          port: connectionData.port,
        };
        if (connectionData.username) clientOptions.username = connectionData.username;
        if (connectionData.password) clientOptions.password = connectionData.password;
      }

      const instance = createClient(clientOptions);
      const identifier = connectionData.type === 2 ? redactUrl(connectionData.url) : `${connectionData.host}:${connectionData.port}`;

      instance.on("error", function (err: any) {
        console.error(`Redis Error [${identifier}]:`, err);
      });

      instance.on("connect", function () {
        console.info(`Redis Connected Successfully [${identifier}]`);
      });

      await instance.connect();
      return instance as RedisClientType;
    } catch (err: any) {
      throw err;
    }
  }

  // ==========================================
  // DYNAMIC ADDITION METHODS (To be called from API/Startup)
  // ==========================================

  public async addAuthInstances(configs: RedisInstanceConfig[]) {
    // Only fetch nodes that were previously added dynamically via API
    const dynamicOldConfigs = this.authRing.getActiveNodes().filter(c => c.isDynamic);

    for (let i = 0; i < configs.length; i++) {
      const identifier = configs[i].type === 2 ? redactUrl(configs[i].url) : configs[i].host;
      // Adding the same node twice would open a second connection and skew the ring.
      if (this.authRing.getConfigByIdentifier(configs[i])) {
        console.info(`Node already in AUTH Ring, skipping: ${identifier}`);
        continue;
      }
      const client = await this.connect(configs[i]);
      this.authRing.addNode(configs[i], client);
      console.info(`Added node to AUTH Ring: ${identifier}`);
      metrics.registerRedis(`ring:auth:${this.authRing.getActiveNodes().length}`, client as any);
    }

    if (dynamicOldConfigs.length > 0) {
      await this.rebalanceRing(this.authRing, dynamicOldConfigs);
    }
  }

  public async addDashboardInstances(configs: RedisInstanceConfig[]) {
    // Only fetch nodes that were previously added dynamically via API
    const dynamicOldConfigs = this.dashboardRing.getActiveNodes().filter(c => c.isDynamic);

    for (let i = 0; i < configs.length; i++) {
      const identifier = configs[i].type === 2 ? redactUrl(configs[i].url) : configs[i].host;
      // Adding the same node twice would open a second connection and skew the ring.
      if (this.dashboardRing.getConfigByIdentifier(configs[i])) {
        console.info(`Node already in DASHBOARD Ring, skipping: ${identifier}`);
        continue;
      }
      const client = await this.connect(configs[i]);
      this.dashboardRing.addNode(configs[i], client);
      console.info(`Added node to DASHBOARD Ring: ${identifier}`);
      metrics.registerRedis(`ring:dashboard:${this.dashboardRing.getActiveNodes().length}`, client as any);
    }

    if (dynamicOldConfigs.length > 0) {
      await this.rebalanceRing(this.dashboardRing, dynamicOldConfigs);
    }
  }

  // ==========================================
  // KEY MIGRATION PROTOCOLS (Using DUMP/RESTORE)
  // ==========================================

  private async rebalanceRing(ring: HashRingService, oldConfigs: RedisInstanceConfig[]) {
    console.info(`[Rebalance] Starting DUMP/RESTORE key migration logic...`);
    let migratedCount = 0;

    for (const oldConfig of oldConfigs) {
      const oldClient = ring.getClient(oldConfig);
      if (!oldClient) continue;

      try {
        const keys = await oldClient.keys("*");
        for (const key of keys) {
          const userId = key.split(":")[0];
          const targetClient = ring.getNodeClient(userId);

          if (targetClient && targetClient !== oldClient) {
            const success = await this.migrateKey(oldClient, targetClient, key);
            if (success) {
              await oldClient.del(key);
              migratedCount++;
            }
          }
        }
      } catch (err: any) {
        const identifier = oldConfig.type === 2 ? redactUrl(oldConfig.url) : `${oldConfig.host}:${oldConfig.port}`;
        console.error(`Error migrating keys from ${identifier}:`, err);
      }
    }
    console.info(`[Rebalance] Successfully migrated ${migratedCount} misplaced keys.`);
  }

  private async drainNode(ring: HashRingService, dyingClient: RedisClientType) {
    console.info(`[Drain] Migrating all keys off dying node to survivors...`);
    let migratedCount = 0;

    try {
      const keys = await dyingClient.keys("*");
      for (const key of keys) {
        const userId = key.split(":")[0];
        const targetClient = ring.getNodeClient(userId);

        if (targetClient && targetClient !== dyingClient) {
          const success = await this.migrateKey(dyingClient, targetClient, key);
          if (success) {
            await dyingClient.del(key);
            migratedCount++;
          }
        }
      }
    } catch (err: any) {
      console.error(`[Drain] Error draining keys from dying node:`, err);
    }
    console.info(`[Drain] Successfully drained ${migratedCount} keys.`);
  }

  // ==========================================
  // MANUAL KEY MIGRATION FALLBACK
  // ==========================================
  
  private async migrateKey(oldClient: RedisClientType, targetClient: RedisClientType, key: string): Promise<boolean> {
    try {
      const dumpValue = await oldClient.dump(key);
      if (!dumpValue) return false;
      const pttl = await oldClient.pTTL(key);
      await targetClient.restore(key, pttl > 0 ? pttl : 0, dumpValue, { REPLACE: true });
      return true;
    } catch (err: any) {
      if (err.message && err.message.includes("DUMP payload version or checksum are wrong")) {
        // Silently fall back to manual copy to avoid flooding the console for every key
        return await this.manualKeyCopy(oldClient, targetClient, key);
      }
      throw err;
    }
  }

  private async manualKeyCopy(oldClient: RedisClientType, targetClient: RedisClientType, key: string): Promise<boolean> {
    const type = await oldClient.type(key);
    const pttl = await oldClient.pTTL(key);

    try {
      switch (type) {
        case "string":
          const strVal = await oldClient.get(key);
          if (strVal !== null) {
            if (pttl > 0) {
              await targetClient.set(key, strVal, { PX: pttl });
            } else {
              await targetClient.set(key, strVal);
            }
          }
          break;
        case "hash":
          const hashVal = await oldClient.hGetAll(key);
          if (Object.keys(hashVal).length > 0) {
            // In Node Redis v4, hSet handles objects directly
            await targetClient.hSet(key, hashVal);
            if (pttl > 0) await targetClient.pExpire(key, pttl);
          }
          break;
        case "list":
          const listVal = await oldClient.lRange(key, 0, -1);
          if (listVal.length > 0) {
            await targetClient.del(key);
            await targetClient.rPush(key, listVal);
            if (pttl > 0) await targetClient.pExpire(key, pttl);
          }
          break;
        case "set":
          const setVal = await oldClient.sMembers(key);
          if (setVal.length > 0) {
            await targetClient.del(key);
            await targetClient.sAdd(key, setVal);
            if (pttl > 0) await targetClient.pExpire(key, pttl);
          }
          break;
        case "zset":
          const zsetVal = await oldClient.zRangeWithScores(key, 0, -1);
          if (zsetVal.length > 0) {
            await targetClient.del(key);
            const zaddArgs = zsetVal.map(item => ({ score: item.score, value: item.value }));
            await targetClient.zAdd(key, zaddArgs);
            if (pttl > 0) await targetClient.pExpire(key, pttl);
          }
          break;
        default:
          console.warn(`[Migration] Unsupported key type '${type}' for key ${key}. Skipping manual fallback.`);
          return false;
      }
      return true;
    } catch (err: any) {
      console.error(`[Migration] Manual copy failed for key ${key} of type ${type}:`, err);
      return false;
    }
  }

  // ==========================================
  // USAGE METHODS FOR CONTROLLERS
  // ==========================================

  public getAuthRedis(userId: string): RedisClientType {
    const client = this.authRing.getNodeClient(userId);
    if (!client) throw new Error("No Redis instances available in Auth Ring.");
    return client;
  }

  public getDashboardRedis(userId: string): RedisClientType {
    const client = this.dashboardRing.getNodeClient(userId);
    if (!client)
      throw new Error("No Redis instances available in Dashboard Ring.");
    return client;
  }

  // ==========================================
  // SHUTDOWN
  // ==========================================
  public async disconnectAll() {
    console.info("Disconnecting Auth Ring...");
    await this.authRing.disconnectAll();

    console.info("Disconnecting Dashboard Ring...");
    await this.dashboardRing.disconnectAll();

    console.info("All Redis clusters shut down successfully.");
  }
  // 1. Saare active Redis nodes dekhne ke liye
  public getActiveClusters() {
    return {
      authNodes: this.authRing.getActiveNodes(),
      dashboardNodes: this.dashboardRing.getActiveNodes(),
    };
  }

  // 2. Auth Ring se specific server hatana
  public async removeAuthInstance(
    configData: Partial<RedisInstanceConfig>
  ): Promise<boolean> {
    const config = this.authRing.getConfigByIdentifier(configData);
    if (!config) return false;

    const dyingClient = this.authRing.getClient(config);
    if (!dyingClient) return false;

    // 1. Mathematically remove node from ring first so hashes route to survivors
    this.authRing.removeNode(config);

    // 2. Safely drain remaining keys from dying connection to survivors
    await this.drainNode(this.authRing, dyingClient);

    // 3. Disconnect connection
    await dyingClient.disconnect();
    return true;
  }

  // 3. Dashboard Ring se specific server hatana
  public async removeDashboardInstance(
    configData: Partial<RedisInstanceConfig>
  ): Promise<boolean> {
    const config = this.dashboardRing.getConfigByIdentifier(configData);
    if (!config) return false;

    const dyingClient = this.dashboardRing.getClient(config);
    if (!dyingClient) return false;

    // 1. Mathematically remove node from ring first so hashes route to survivors
    this.dashboardRing.removeNode(config);

    // 2. Safely drain remaining keys from dying connection to survivors
    await this.drainNode(this.dashboardRing, dyingClient);

    // 3. Disconnect connection
    await dyingClient.disconnect();
    return true;
  }
}

// Singleton Pattern export
const redisManager = new RedisManager();
export default redisManager;