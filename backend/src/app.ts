import cors from "cors";
import express, { ErrorRequestHandler, RequestHandler } from "express";
import { pool } from "./database/pool";
import { CircuitUnavailableError, requestReadCircuitBreaker } from "./database/circuit-breaker";
import {
  createRequestController,
  listRequestsController,
  RequestValidationError,
  transitionRequestStatusController
} from "./requests/request.controller";
import { PgRequestRepository } from "./requests/request.repository";
import { createRedisRequestListCache } from "./requests/request-list.cache";
import { RequestService } from "./requests/request.service";
import { redisCacheStore } from "./redis/redis-client";
import { createRateLimitMiddleware, RateLimitFailureMode } from "./rate-limit/rate-limit.middleware";
import { createRedisTokenBucket, TokenBucketStore } from "./rate-limit/token-bucket";
import { recordApiRequest } from "./observability/http-metrics.middleware";
import { metricsRegistry } from "./observability/metrics";
import { redisClient } from "./redis/redis-client";
import { logWithTrace, tracingMiddleware } from "./observability/tracing-context";
import swaggerUi from "swagger-ui-express";
import { openApiSpec } from "./openapi/openapi";
import { assertResponseSchema } from "./openapi/schema-validation";
import {
  AuthenticationRequiredError,
  AuthorizationDeniedError,
  createAuthenticationMiddleware,
  requireRoles
} from "./auth/auth.middleware";
import { createMetricsAuthentication } from "./auth/metrics-auth.middleware";

const errorHandler: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
  if (error instanceof CircuitUnavailableError) {
    response.setHeader("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1_000))));
    response.status(503).json(assertResponseSchema("Error", {
      error: "Database temporarily unavailable"
    }));
    return;
  }

  if (error instanceof AuthorizationDeniedError) {
    response.status(403).json(assertResponseSchema("Error", { error: "Insufficient permissions" }));
    return;
  }

  if (error instanceof AuthenticationRequiredError) {
    response.setHeader("WWW-Authenticate", 'Bearer realm="flowops-api"');
    response.status(401).json(assertResponseSchema("Error", { error: "Unauthorized" }));
    return;
  }

  if (error instanceof RequestValidationError) {
    response.status(error.statusCode).json(assertResponseSchema("Error", { error: error.message }));
    return;
  }

  if (
    typeof error === "object" &&
    error !== null &&
    "type" in error &&
    error.type === "entity.parse.failed"
  ) {
    response.status(400).json(assertResponseSchema("Error", {
      error: "Request body must contain valid JSON"
    }));
    return;
  }

  logWithTrace("error", "request_failed", {
    error: error instanceof Error ? error.message : String(error)
  });
  response.status(500).json(assertResponseSchema("Error", { error: "Internal server error" }));
};

export const requestRepository = new PgRequestRepository();
export const requestListCache = createRedisRequestListCache(
  positiveIntegerEnv("REQUEST_LIST_CACHE_TTL_SECONDS", 60)
);
const rateLimitCapacity = positiveIntegerEnv("API_RATE_LIMIT_PER_MINUTE", 100);
const rateLimitFailureMode = getRateLimitFailureMode(process.env.API_RATE_LIMIT_FAILURE_MODE);
const tokenBucket = createRedisTokenBucket({
  capacity: rateLimitCapacity,
  refillWindowMs: 60_000
});

export function createApp(
  requestService: RequestService = new RequestService(requestRepository, requestListCache),
  rateLimitStore: TokenBucketStore = tokenBucket,
  databaseReady: () => Promise<void> = () =>
    requestReadCircuitBreaker.execute(() => pool.query("SELECT 1").then(() => undefined)),
  authentication: RequestHandler = createAuthenticationMiddleware({
    issuer: process.env.AUTH_ISSUER ?? process.env.SOCKET_AUTH_ISSUER ?? "http://localhost:8080/realms/flowops",
    audience: process.env.AUTH_AUDIENCE ?? process.env.SOCKET_AUTH_AUDIENCE ?? "flowops-api",
    jwksUrl: process.env.AUTH_JWKS_URL ?? process.env.SOCKET_AUTH_JWKS_URL ??
      "http://localhost:8080/realms/flowops/protocol/openid-connect/certs"
  })
): express.Express {
  const app = express();

  app.use(tracingMiddleware());
  app.use(cors({
    origin: process.env.CORS_ORIGIN ?? "http://localhost:4200",
    exposedHeaders: ["X-Correlation-ID", "Retry-After", "RateLimit-Limit", "RateLimit-Remaining"]
  }));
  app.use(express.json());

  app.get("/api-docs/openapi.json", (_request, response) => {
    response.json(openApiSpec);
  });
  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.get("/health", (_request, response) => {
    response.json(assertResponseSchema("Health", { status: "ok", service: "flowops-api" }));
  });

  app.get("/health/live", (_request, response) => {
    response.json(assertResponseSchema("Health", { status: "ok" }));
  });

  app.get("/health/ready", (_request, response) => {
    void databaseReady().then(() => {
      response.json(assertResponseSchema("Health", {
        status: "ready",
        dependencies: {
          yugabyte: "ready",
          redis: redisClient.status === "ready" ? "ready" : "degraded"
        }
      }));
    }).catch((error: unknown) => {
      response.status(503).json(assertResponseSchema("Health", {
        status: "not_ready",
        dependencies: {
          yugabyte: "unavailable",
          redis: redisClient.status === "ready" ? "ready" : "degraded"
        },
        error: error instanceof CircuitUnavailableError
          ? "Database temporarily unavailable"
          : "Readiness check failed"
      }));
    });
  });

  app.get("/metrics", createMetricsAuthentication(authentication), (_request, response, next) => {
    void metricsRegistry.metrics()
      .then((metrics) => {
        response.setHeader("Content-Type", metricsRegistry.contentType);
        response.send(metrics);
      })
      .catch(next);
  });

  app.use("/api", recordApiRequest);
  app.use("/api", createRateLimitMiddleware(rateLimitStore, {
    capacity: rateLimitCapacity,
    failureMode: rateLimitFailureMode
  }));
  app.use("/api", authentication);

  app.route("/api/requests")
    .get(requireRoles("EMPLOYEE", "APPROVER", "ADMIN"), listRequestsController(requestService))
    .post(requireRoles("EMPLOYEE", "ADMIN"), createRequestController(requestService));
  app.patch(
    "/api/requests/:id/status",
    requireRoles("APPROVER", "ADMIN"),
    transitionRequestStatusController(requestService)
  );
  app.use(errorHandler);
  return app;
}

export async function closeDatabasePool(): Promise<void> {
  await pool.end();
}

export async function closeRedisClient(): Promise<void> {
  await redisCacheStore.close();
}

function positiveIntegerEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function getRateLimitFailureMode(value: string | undefined): RateLimitFailureMode {
  if (value === undefined || value === "") {
    return "open";
  }
  if (value !== "open" && value !== "closed") {
    throw new Error("API_RATE_LIMIT_FAILURE_MODE must be open or closed");
  }
  return value;
}
