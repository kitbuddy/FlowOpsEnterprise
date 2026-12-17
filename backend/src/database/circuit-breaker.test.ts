import assert from "node:assert/strict";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { CircuitBreaker, CircuitExecutionTimeoutError, CircuitOpenError } from "./circuit-breaker";
import { createApp } from "../app";
import { testPrincipalMiddleware } from "../auth/auth.test-helpers";
import { RequestService } from "../requests/request.service";
import { RequestRepository } from "../requests/request.types";
import { RateLimitDecision, TokenBucketStore } from "../rate-limit/token-bucket";

const requestRepository: RequestRepository = {
  async create(): Promise<never> {
    throw new Error("not used");
  },
  async list(): Promise<never> {
    throw new CircuitOpenError("yugabyte_read", "OPEN", 2_500);
  },
  async transitionStatus(): Promise<never> {
    throw new Error("not used");
  }
};

const unlimitedRateLimitStore: TokenBucketStore = {
  async consume(): Promise<RateLimitDecision> {
    return { allowed: true, remaining: 99, retryAfterSeconds: 0 };
  }
};

async function getBaseUrl(server: Server): Promise<string> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once("listening", resolve));
  }
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("CircuitBreaker", () => {
  it("opens at the configured failure threshold and permits one recovery probe", async () => {
    let now = 10_000;
    const transitions: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => { transitions.push(String(message)); };
    const breaker = new CircuitBreaker({
      name: "test_read",
      failureThreshold: 2,
      executionTimeoutMs: 100,
      recoveryIntervalMs: 500,
      now: () => now
    });

    try {
      await assert.rejects(breaker.execute(async () => { throw new Error("db failure"); }), /db failure/);
      assert.equal(breaker.state, "CLOSED");
      await assert.rejects(breaker.execute(async () => { throw new Error("db failure"); }), /db failure/);
      assert.equal(breaker.state, "OPEN");
      await assert.rejects(
        breaker.execute(async () => "not run"),
        (error: unknown) => error instanceof CircuitOpenError && error.retryAfterMs === 500
      );

      now += 500;
      let releaseProbe!: (value: string) => void;
      const probe = breaker.execute(() => new Promise<string>((resolve) => { releaseProbe = resolve; }));
      assert.equal(breaker.state, "HALF_OPEN");
      await assert.rejects(
        breaker.execute(async () => "second probe"),
        CircuitOpenError
      );
      releaseProbe("recovered");
      assert.equal(await probe, "recovered");
      assert.equal(breaker.state, "CLOSED");
      assert.equal(breaker.failureCount, 0);
      assert.deepEqual(transitions.map((value) => JSON.parse(value).to), ["OPEN", "HALF_OPEN", "CLOSED"]);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("reopens after a failed half-open probe", async () => {
    let now = 0;
    const breaker = new CircuitBreaker({
      name: "test_read",
      failureThreshold: 1,
      executionTimeoutMs: 100,
      recoveryIntervalMs: 200,
      now: () => now
    });

    await assert.rejects(breaker.execute(async () => { throw new Error("offline"); }));
    now = 200;
    await assert.rejects(breaker.execute(async () => { throw new Error("still offline"); }), /still offline/);
    assert.equal(breaker.state, "OPEN");
    await assert.rejects(breaker.execute(async () => "blocked"), CircuitOpenError);
  });

  it("counts execution timeouts as failures", async () => {
    const breaker = new CircuitBreaker({
      name: "timeout_read",
      failureThreshold: 1,
      executionTimeoutMs: 5,
      recoveryIntervalMs: 100
    });
    await assert.rejects(
      breaker.execute(() => new Promise<string>((resolve) => setTimeout(() => resolve("late"), 30))),
      CircuitExecutionTimeoutError
    );
    assert.equal(breaker.state, "OPEN");
  });

  it("returns HTTP 503 with Retry-After when a read circuit is open", async () => {
    const app = createApp(
      new RequestService(requestRepository),
      unlimitedRateLimitStore,
      undefined,
      testPrincipalMiddleware()
    );
    const server = app.listen(0, "127.0.0.1");
    const baseUrl = await getBaseUrl(server);
    try {
      const response = await fetch(`${baseUrl}/api/requests`);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("retry-after"), "3");
      assert.deepEqual(await response.json(), { error: "Database temporarily unavailable" });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
