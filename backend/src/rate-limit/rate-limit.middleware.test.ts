import assert from "node:assert/strict";
import express from "express";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createRateLimitMiddleware } from "./rate-limit.middleware";
import { RateLimitDecision, TokenBucketStore } from "./token-bucket";

class FakeTokenBucket implements TokenBucketStore {
  readonly clients: string[] = [];
  failure: Error | undefined;
  remaining = 1;
  retryAfterSeconds = 1;

  async consume(clientIp: string): Promise<RateLimitDecision> {
    this.clients.push(clientIp);
    if (this.failure) {
      throw this.failure;
    }
    if (this.remaining > 0) {
      this.remaining--;
      return { allowed: true, remaining: this.remaining, retryAfterSeconds: 0 };
    }
    return { allowed: false, remaining: 0, retryAfterSeconds: this.retryAfterSeconds };
  }
}

async function getBaseUrl(server: Server): Promise<string> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once("listening", resolve));
  }
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("API rate limit middleware", () => {
  it("returns 429 with Retry-After after the token bucket is exhausted", async () => {
    const store = new FakeTokenBucket();
    const app = express();
    app.use("/api", createRateLimitMiddleware(store, { capacity: 1, failureMode: "open" }));
    app.get("/api/resource", (_request, response) => response.json({ ok: true }));
    const server = app.listen(0, "127.0.0.1");
    const baseUrl = await getBaseUrl(server);
    try {
      const allowed = await fetch(`${baseUrl}/api/resource`);
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get("ratelimit-limit"), "1");
      assert.equal(allowed.headers.get("ratelimit-remaining"), "0");

      const limited = await fetch(`${baseUrl}/api/resource`);
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get("retry-after"), "1");
      assert.deepEqual(await limited.json(), { error: "Too many requests" });
      assert.equal(store.clients.length, 2);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("fails open when Redis is unavailable and logs the fallback", async () => {
    const store = new FakeTokenBucket();
    store.failure = new Error("Redis unavailable");
    const originalWarn = console.warn;
    const logs: string[] = [];
    console.warn = (message?: unknown) => { logs.push(String(message)); };
    const app = express();
    app.use("/api", createRateLimitMiddleware(store, { capacity: 100, failureMode: "open" }));
    app.get("/api/resource", (_request, response) => response.json({ ok: true }));
    const server = app.listen(0, "127.0.0.1");
    const baseUrl = await getBaseUrl(server);
    try {
      const response = await fetch(`${baseUrl}/api/resource`);
      assert.equal(response.status, 200);
      assert.ok(logs.some((entry) => entry.includes('"message":"api_rate_limit_redis_failure"')));
      assert.ok(logs.some((entry) => entry.includes('"failureMode":"open"')));
    } finally {
      console.warn = originalWarn;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("fails closed with 503 and Retry-After when Redis is unavailable", async () => {
    const store = new FakeTokenBucket();
    store.failure = new Error("Redis unavailable");
    const originalError = console.error;
    const logs: string[] = [];
    console.error = (message?: unknown) => { logs.push(String(message)); };
    const app = express();
    app.use("/api", createRateLimitMiddleware(store, { capacity: 100, failureMode: "closed" }));
    app.get("/api/resource", (_request, response) => response.json({ ok: true }));
    const server = app.listen(0, "127.0.0.1");
    const baseUrl = await getBaseUrl(server);
    try {
      const response = await fetch(`${baseUrl}/api/resource`);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("retry-after"), "1");
      assert.deepEqual(await response.json(), {
        error: "Rate limiting is temporarily unavailable"
      });
      assert.ok(logs.some((entry) => entry.includes('"failureMode":"closed"')));
    } finally {
      console.error = originalError;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
