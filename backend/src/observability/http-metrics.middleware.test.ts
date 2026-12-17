import assert from "node:assert/strict";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { createApp } from "../app";
import { RequestService } from "../requests/request.service";
import { RequestRepository } from "../requests/request.types";
import { RateLimitDecision, TokenBucketStore } from "../rate-limit/token-bucket";
import { testPrincipalMiddleware } from "../auth/auth.test-helpers";

const noRequestsRepository: RequestRepository = {
  async create(): Promise<never> {
    throw new Error("not used");
  },
  async list(): Promise<never> {
    throw new Error("not used");
  },
  async transitionStatus(): Promise<never> {
    throw new Error("not used");
  }
};

const allowRateLimit: TokenBucketStore = {
  async consume(): Promise<RateLimitDecision> {
    return { allowed: true, remaining: 99, retryAfterSeconds: 0 };
  }
};

async function baseUrl(server: Server): Promise<string> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once("listening", resolve));
  }
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

describe("API observability endpoints", () => {
  it("keeps liveness independent of dependency readiness", async () => {
    const app = createApp(
      new RequestService(noRequestsRepository),
      allowRateLimit,
      async () => { throw new Error("database down"); },
      testPrincipalMiddleware()
    );
    const server = app.listen(0, "127.0.0.1");
    const base = await baseUrl(server);
    try {
      const live = await fetch(`${base}/health/live`);
      assert.equal(live.status, 200);
      assert.deepEqual(await live.json(), { status: "ok" });

      const ready = await fetch(`${base}/health/ready`);
      assert.equal(ready.status, 503);
      assert.equal((await ready.json()).status, "not_ready");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("exports Prometheus HTTP request, latency, and error metrics", async () => {
    const app = createApp(
      new RequestService(noRequestsRepository),
      allowRateLimit,
      async () => undefined,
      testPrincipalMiddleware()
    );
    const server = app.listen(0, "127.0.0.1");
    const base = await baseUrl(server);
    try {
      const invalid = await fetch(`${base}/api/requests?page=invalid`);
      assert.equal(invalid.status, 400);
      const response = await fetch(`${base}/metrics`);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/plain/);
      const metrics = await response.text();
      assert.match(metrics, /flowops_api_requests_total\{[^}]*method="GET"[^}]*status_code="400"/);
      assert.match(metrics, /flowops_api_request_duration_seconds_bucket/);
      assert.match(metrics, /flowops_rate_limit_requests_total/);
      assert.match(metrics, /flowops_circuit_breaker_state\{[^}]*circuit="yugabyte_read"/);
      assert.match(metrics, /flowops_request_list_cache_total/);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
