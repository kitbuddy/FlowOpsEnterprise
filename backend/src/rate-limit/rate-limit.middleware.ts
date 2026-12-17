import { NextFunction, Request, RequestHandler, Response } from "express";
import {
  clientKeyForIp,
  logRateLimitFailure,
  TokenBucketStore
} from "./token-bucket";
import { rateLimitRequestsTotal } from "../observability/metrics";
import { logWithTrace } from "../observability/tracing-context";
import { assertResponseSchema } from "../openapi/schema-validation";

export type RateLimitFailureMode = "open" | "closed";

export interface RateLimitMiddlewareOptions {
  capacity: number;
  failureMode: RateLimitFailureMode;
}

function clientIp(request: Request): string {
  return request.ip || request.socket.remoteAddress || "unknown";
}

export function createRateLimitMiddleware(
  store: TokenBucketStore,
  options: RateLimitMiddlewareOptions
): RequestHandler {
  if (!Number.isSafeInteger(options.capacity) || options.capacity <= 0) {
    throw new Error("Rate limit capacity must be a positive integer");
  }

  return (request: Request, response: Response, next: NextFunction): void => {
    const ip = clientIp(request);
    void store.consume(ip).then((decision) => {
      response.setHeader("RateLimit-Limit", String(options.capacity));
      response.setHeader("RateLimit-Remaining", String(Math.max(0, decision.remaining)));
      if (!decision.allowed) {
        rateLimitRequestsTotal.labels("limited").inc();
        logWithTrace("warn", "api_rate_limit_exceeded", {
          clientId: clientKeyForIp(ip).slice(0, 16),
          retryAfterSeconds: decision.retryAfterSeconds
        });
        response.setHeader("Retry-After", String(decision.retryAfterSeconds));
        response.status(429).json(assertResponseSchema("Error", { error: "Too many requests" }));
        return;
      }
      rateLimitRequestsTotal.labels("allowed").inc();
      next();
    }).catch((error: unknown) => {
      logRateLimitFailure(options.failureMode, ip, error);
      rateLimitRequestsTotal.labels(`redis_error_${options.failureMode}`).inc();
      if (options.failureMode === "open") {
        next();
        return;
      }
      response.setHeader("Retry-After", "1");
      response.status(503).json(assertResponseSchema("Error", {
        error: "Rate limiting is temporarily unavailable"
      }));
    });
  };
}
