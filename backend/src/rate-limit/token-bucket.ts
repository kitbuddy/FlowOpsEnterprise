import { createHash } from "node:crypto";
import Redis from "ioredis";
import { ensureRedisConnected, redisClient } from "../redis/redis-client";
import { logWithTrace } from "../observability/tracing-context";

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export interface TokenBucketConfig {
  capacity: number;
  refillWindowMs: number;
  keyPrefix?: string;
}

export interface TokenBucketStore {
  consume(clientKey: string): Promise<RateLimitDecision>;
}

export const TOKEN_BUCKET_LUA = `
local capacity = tonumber(ARGV[1])
local refill_window_ms = tonumber(ARGV[2])
local rate_per_ms = capacity / refill_window_ms
local time_parts = redis.call('TIME')
local now_ms = (tonumber(time_parts[1]) * 1000) + math.floor(tonumber(time_parts[2]) / 1000)
local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'updated_at')
local tokens = tonumber(bucket[1]) or capacity
local updated_at = tonumber(bucket[2]) or now_ms

local elapsed_ms = math.max(0, now_ms - updated_at)
tokens = math.min(capacity, tokens + (elapsed_ms * rate_per_ms))
local allowed = 0
local retry_after_ms = 0

if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry_after_ms = math.ceil((1 - tokens) / rate_per_ms)
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'updated_at', now_ms)
redis.call('PEXPIRE', KEYS[1], refill_window_ms)
return { allowed, math.floor(tokens), retry_after_ms }
`;

function log(
  level: "info" | "warn" | "error",
  message: string,
  fields: Record<string, unknown> = {}
): void {
  logWithTrace(level, message, fields);
}

export function clientKeyForIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex");
}

export class RedisTokenBucket implements TokenBucketStore {
  private readonly keyPrefix: string;

  constructor(
    private readonly client: Redis,
    private readonly config: TokenBucketConfig
  ) {
    if (!Number.isSafeInteger(config.capacity) || config.capacity <= 0) {
      throw new Error("Rate limit capacity must be a positive integer");
    }
    if (!Number.isSafeInteger(config.refillWindowMs) || config.refillWindowMs <= 0) {
      throw new Error("Rate limit refill window must be a positive integer");
    }
    this.keyPrefix = config.keyPrefix ?? "flowops:rate-limit";
  }

  async consume(clientKey: string): Promise<RateLimitDecision> {
    await ensureRedisConnected(this.client);
    const key = `${this.keyPrefix}:${clientKeyForIp(clientKey)}`;
    const result: unknown = await this.client.eval(
      TOKEN_BUCKET_LUA,
      1,
      key,
      String(this.config.capacity),
      String(this.config.refillWindowMs)
    );

    if (
      !Array.isArray(result) ||
      result.length !== 3 ||
      result.some((part) => typeof part !== "number" && typeof part !== "string")
    ) {
      throw new Error("Redis token bucket returned an invalid response");
    }

    const allowed = Number(result[0]);
    const remaining = Number(result[1]);
    const retryAfterMs = Number(result[2]);
    if (
      (allowed !== 0 && allowed !== 1) ||
      !Number.isFinite(remaining) ||
      !Number.isFinite(retryAfterMs) ||
      retryAfterMs < 0
    ) {
      throw new Error("Redis token bucket returned invalid rate limit values");
    }

    return {
      allowed: allowed === 1,
      remaining,
      retryAfterSeconds: retryAfterMs > 0 ? Math.max(1, Math.ceil(retryAfterMs / 1000)) : 0
    };
  }
}

export function createRedisTokenBucket(config: TokenBucketConfig): RedisTokenBucket {
  return new RedisTokenBucket(redisClient, config);
}

export function logRateLimitFailure(
  mode: "open" | "closed",
  ip: string,
  error: unknown
): void {
  log(mode === "open" ? "warn" : "error", "api_rate_limit_redis_failure", {
    failureMode: mode,
    clientId: clientKeyForIp(ip).slice(0, 16),
    error: error instanceof Error ? error.message : String(error)
  });
}
