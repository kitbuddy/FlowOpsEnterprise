import assert from "node:assert/strict";
import { createServer } from "node:http";
import express from "express";
import { context } from "@opentelemetry/api";
import { describe, it } from "node:test";
import {
  captureTraceMetadata,
  contextFromTraceMetadata,
  correlationIdFromContext,
  tracingMiddleware,
  withCorrelationId
} from "./tracing-context";

describe("tracing context", () => {
  it("captures and restores correlation metadata across asynchronous boundaries", () => {
    const active = withCorrelationId(context.active(), "request-123");
    const metadata = captureTraceMetadata(active);
    const restored = contextFromTraceMetadata(metadata);

    assert.equal(metadata.correlationId, "request-123");
    assert.equal(correlationIdFromContext(restored), "request-123");
  });

  it("returns valid incoming IDs and replaces unsafe IDs", async () => {
    const app = express();
    app.use(tracingMiddleware());
    app.get("/", (request, response) => {
      response.json({ correlationId: request.header("x-correlation-id") });
    });
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    try {
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const validResponse = await fetch(baseUrl, {
        headers: { "X-Correlation-ID": "client.request-42" }
      });
      assert.equal(validResponse.headers.get("x-correlation-id"), "client.request-42");
      assert.deepEqual(await validResponse.json(), { correlationId: "client.request-42" });

      const unsafeResponse = await fetch(baseUrl, {
        headers: { "X-Correlation-ID": "not/allowed" }
      });
      const generatedId = unsafeResponse.headers.get("x-correlation-id");
      assert.match(generatedId ?? "", /^[0-9a-f-]{36}$/);
      assert.deepEqual(await unsafeResponse.json(), { correlationId: generatedId });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) =>
        error ? reject(error) : resolve()
      ));
    }
  });
});
