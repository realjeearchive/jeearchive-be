"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.rabbitMQClient = void 0;
const amqplib_1 = __importDefault(require("amqplib"));
const env_1 = require("../../config/env");
const ApiError_1 = __importDefault(require("../../utils/ApiError"));
class RabbitMQClient {
    connection = null;
    channel = null;
    connected = false;
    hasConnectedOnce = false;
    reconnectAttempts = 0;
    reconnecting = false; // 🔒 Lock flag
    exitOnFailure = false;
    reconnectListeners = [];
    MAX_RECONNECT_ATTEMPTS = 10;
    RECONNECT_DELAY_MS = 5000;
    isConnected() {
        return this.connected && this.channel !== null;
    }
    setExitOnFailure(enabled) {
        this.exitOnFailure = enabled;
    }
    onReconnect(listener) {
        if (!this.reconnectListeners.includes(listener)) {
            this.reconnectListeners.push(listener);
        }
    }
    forceReconnect() {
        this.handleDisconnect();
    }
    async connect() {
        if (this.connected && this.channel)
            return;
        try {
            console.log(`Connecting to RabbitMQ... (Attempt ${this.reconnectAttempts + 1})`);
            if (!env_1.RABBITMQ_CONNECTION) {
                throw new Error("FATAL: RABBITMQ_CONNECTION is undefined. Check .env.dev loading.");
            }
            this.connection = await amqplib_1.default.connect(env_1.RABBITMQ_CONNECTION);
            this.channel = await this.connection.createChannel();
            this.connected = true;
            this.reconnecting = false;
            this.reconnectAttempts = 0;
            console.log("RabbitMQ Connected Successfully");
            const currentConnection = this.connection;
            const currentChannel = this.channel;
            currentConnection.on("error", (err) => {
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
            currentChannel.on("error", (err) => {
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
                console.log(`Re-registering ${this.reconnectListeners.length} RabbitMQ consumer(s)...`);
                for (const listener of this.reconnectListeners) {
                    try {
                        await listener();
                    }
                    catch (err) {
                        console.error("Failed to re-register RabbitMQ consumer after reconnect:", err?.message || err);
                        this.handleDisconnect();
                        return;
                    }
                }
            }
            this.hasConnectedOnce = true;
        }
        catch (error) {
            console.error("RabbitMQ Connection Failed:", error.message);
            this.connected = false;
            this.channel = null;
            this.connection = null;
            this.reconnecting = true;
            await this.scheduleReconnect();
        }
    }
    handleDisconnect() {
        // Prevent multiple simultaneous reconnect loops
        if (this.reconnecting)
            return;
        this.connected = false;
        this.channel = null;
        this.connection = null;
        this.reconnecting = true;
        this.scheduleReconnect();
    }
    async scheduleReconnect() {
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
        console.log(`Reconnecting in ${delay / 1000}s... (Attempt ${this.reconnectAttempts}/${this.MAX_RECONNECT_ATTEMPTS})`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        await this.connect();
    }
    async getChannel() {
        // If reconnection is in progress, wait until it resolves
        if (this.reconnecting) {
            console.log("Waiting for RabbitMQ reconnection...");
            await this.waitForReconnection();
        }
        if (!this.channel || !this.connected) {
            await this.connect();
        }
        return this.channel;
    }
    // Polls until reconnection is done or channel is available
    waitForReconnection() {
        return new Promise((resolve, reject) => {
            const interval = setInterval(() => {
                if (this.connected && this.channel) {
                    clearInterval(interval);
                    resolve();
                }
                else if (!this.reconnecting && (!this.connected || !this.channel)) {
                    // Reconnection gave up
                    clearInterval(interval);
                    reject(new ApiError_1.default("RabbitMQ is unavailable after reconnection attempts", new Error("Reconnection failed")));
                }
            }, 500);
        });
    }
}
exports.rabbitMQClient = new RabbitMQClient();
