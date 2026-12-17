import Redis from "ioredis";
import { logWithTrace } from "../observability/tracing-context";

const generationKey = "flowops:requests:cache-generation";

function log(level: "info" | "warn" | "error", message: string, fields: Record<string, unknown> = {}): void {
  logWithTrace(level, message, fields);
}

export class RedisCacheStore {
  private cacheGenerationPromise: Promise<string> | undefined;
  private connectionEpoch = 0;
  private cacheReady = false;

  constructor(private readonly client: Redis) {
    client.on("ready", () => this.initializeCacheGeneration());
    client.on("close", () => {
      this.connectionEpoch++;
      this.cacheReady = false;
      this.cacheGenerationPromise = undefined;
      log("warn", "redis_connection_closed");
    });
    client.on("reconnecting", (delay: number) => {
      this.cacheReady = false;
      log("warn", "redis_reconnecting", { delayMs: delay });
    });
    client.on("error", (error: Error) => {
      log("error", "redis_client_error", { error: error.message });
    });
    client.on("ready", () => log("info", "redis_connection_ready"));
  }

  async getGeneration(): Promise<string | null> {
    if (!await this.ensureReady()) {
      return null;
    }

    return this.client.get(generationKey);
  }

  async get(key: string): Promise<string | null> {
    if (!await this.ensureReady()) {
      throw new Error("Redis is unavailable");
    }
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (!await this.ensureReady()) {
      throw new Error("Redis is unavailable");
    }
    await this.client.set(key, value, "EX", ttlSeconds);
  }

  async invalidate(): Promise<void> {
    if (!await this.ensureReady()) {
      throw new Error("Redis is unavailable");
    }
    await this.client.incr(generationKey);
  }

  async close(): Promise<void> {
    if (this.client.status === "end") {
      return;
    }
    if (this.client.status !== "ready") {
      this.client.disconnect();
      return;
    }
    await this.client.quit();
  }

  private async ensureReady(): Promise<boolean> {
    if (this.client.status === "wait") {
      void ensureRedisConnected(this.client).catch((error: unknown) => {
        log("error", "redis_initial_connection_failed", {
          error: error instanceof Error ? error.message : String(error)
        });
      });
      return false;
    }

    if (this.client.status !== "ready") {
      return false;
    }

    if (!this.cacheGenerationPromise) {
      this.initializeCacheGeneration();
    }
    if (!this.cacheGenerationPromise) {
      return false;
    }

    try {
      await this.cacheGenerationPromise;
      return this.cacheReady;
    } catch {
      return false;
    }
  }

  private initializeCacheGeneration(): void {
    const epoch = ++this.connectionEpoch;
    this.cacheReady = false;
    this.cacheGenerationPromise = this.client.incr(generationKey).then(
      (generation) => {
        if (epoch === this.connectionEpoch) {
          this.cacheReady = true;
          log("info", "redis_request_cache_generation_started", { generation: String(generation) });
        }
        return String(generation);
      },
      (error: unknown) => {
        if (epoch === this.connectionEpoch) {
          this.cacheGenerationPromise = undefined;
        }
        log("error", "redis_cache_generation_initialization_failed", {
          error: error instanceof Error ? error.message : String(error)
        });
        throw error;
      }
    );
    void this.cacheGenerationPromise.catch(() => undefined);
  }
}

export const redisClient = new Redis(process.env.REDIS_URL ?? "redis://redis:6379", {
  lazyConnect: true,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: 1_000,
  retryStrategy: (attempt) => Math.min(attempt * 250, 5_000)
});

const redisConnectPromises = new WeakMap<Redis, Promise<void>>();

export async function ensureRedisConnected(client: Redis = redisClient): Promise<void> {
  if (client.status === "ready") {
    return;
  }
  if (client.status === "wait") {
    let connectPromise = redisConnectPromises.get(client);
    if (!connectPromise) {
      connectPromise = client.connect().finally(() => {
        redisConnectPromises.delete(client);
      });
      redisConnectPromises.set(client, connectPromise);
    }
    await connectPromise;
    return;
  }
  const connectPromise = redisConnectPromises.get(client);
  if (client.status === "connecting" && connectPromise) {
    await connectPromise;
  }
  const status: string = client.status;
  if (status !== "ready") {
    throw new Error(`Redis is not ready (status: ${status})`);
  }
}

export const redisCacheStore = new RedisCacheStore(redisClient);
