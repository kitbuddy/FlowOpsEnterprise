export const openApiDocumentId = "https://flowops.enterprise/openapi.json";

const errorResponse = {
  type: "object",
  required: ["error"],
  properties: {
    error: { type: "string" }
  },
  additionalProperties: true
};

const requestRecordSchema = {
  type: "object",
  required: [
    "id",
    "title",
    "description",
    "status",
    "created_by",
    "created_at",
    "updated_at"
  ],
  properties: {
    id: { type: "string", format: "uuid" },
    title: { type: "string" },
    description: { type: ["string", "null"] },
    status: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] },
    created_by: { type: "string", format: "uuid" },
    created_at: { type: "string", format: "date-time" },
    updated_at: { type: "string", format: "date-time" }
  },
  additionalProperties: false
};

const requestListSchema = {
  type: "object",
  required: ["records", "pagination"],
  properties: {
    records: { type: "array", items: requestRecordSchema },
    pagination: {
      type: "object",
      required: ["totalRecords", "totalPages", "page", "pageSize"],
      properties: {
        totalRecords: { type: "integer", minimum: 0 },
        totalPages: { type: "integer", minimum: 0 },
        page: { type: "integer", minimum: 1 },
        pageSize: { type: "integer", minimum: 1, maximum: 100 }
      },
      additionalProperties: false
    }
  },
  additionalProperties: false
};

const commonResponses = {
  "400": {
    description: "Invalid JSON, request body, path parameter, or query parameter.",
    content: { "application/json": { schema: errorResponse } }
  },
  "429": {
    description: "The per-IP token bucket is exhausted. Retry after the indicated delay.",
    headers: {
      "Retry-After": {
        description: "Seconds until another request is permitted.",
        schema: { type: "integer", minimum: 1 }
      },
      "RateLimit-Limit": { schema: { type: "integer" } },
      "RateLimit-Remaining": { schema: { type: "integer", minimum: 0 } }
    },
    content: { "application/json": { schema: errorResponse }
    }
  },
  "500": {
    description: "Unexpected server error.",
    content: { "application/json": { schema: errorResponse } }
  }
};
const apiSuccessHeaders = {
  "X-Correlation-ID": { schema: { type: "string" } },
  "RateLimit-Limit": { schema: { type: "integer" } },
  "RateLimit-Remaining": { schema: { type: "integer", minimum: 0 } }
};

export const openApiSpec = {
  openapi: "3.1.0",
  jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
  info: {
    title: "FlowOps Enterprise API",
    version: "1.0.0",
    summary: "Request management and service health API.",
    description: [
      "All request-management and metrics endpoints require a Keycloak access token. Tokens are verified against the configured JWKS, issuer, flowops-api audience, RS256 signature, and expiration.",
      "Realm roles are EMPLOYEE, APPROVER, and ADMIN. EMPLOYEE may create and list only their own requests. APPROVER may list all requests and decide pending requests. ADMIN may perform all request-management operations and access metrics.",
      "The created_by field is assigned from the validated JWT subject and is never accepted from the request body.",
      "Every response includes X-Correlation-ID. A valid incoming X-Correlation-ID is echoed; otherwise the API generates one. IDs may contain 1-128 ASCII letters, digits, dot, underscore, colon, or hyphen.",
      "Every /api request is rate limited by client IP using a distributed Redis token bucket, default capacity 100 per minute. 429 responses include Retry-After. If Redis is unavailable, the default fail-open mode allows requests; fail-closed mode returns 503 with Retry-After: 1.",
      "RateLimit-Limit and RateLimit-Remaining are returned on requests admitted by the limiter; requests rejected with 429 also include Retry-After.",
      "Database-dependent read operations can return 503 with Retry-After when the YugabyteDB circuit breaker is open or a read times out. A valid Redis cache hit may still satisfy a request while the database circuit is open.",
      "The list API supports server-side pagination, status filtering, title substring search, and creation-time sorting."
    ].join("\n\n")
  },
  servers: [{ url: "http://localhost:3000", description: "Local development API" }],
  tags: [
    { name: "Requests", description: "Request creation, listing, and decisions." },
    { name: "Health", description: "Process and dependency health checks." },
    { name: "Observability", description: "Prometheus metrics." },
    { name: "Documentation", description: "Machine-readable API contract." }
  ],
  components: {
    securitySchemes: {
      KeycloakJwt: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Keycloak access token. RS256 signature and signing key are checked using JWKS; issuer, flowops-api audience, expiration, and subject are required."
      },
      MetricsScrapeToken: {
        type: "http",
        scheme: "bearer",
        description: "Private Compose service credential accepted only by the metrics endpoint. Never expose or commit this token."
      }
    },
    parameters: {
      CorrelationId: {
        name: "X-Correlation-ID",
        in: "header",
        required: false,
        description: "Optional caller correlation ID; invalid values are replaced with a generated ID. The response always includes this header.",
        schema: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9._:-]+$"
        }
      }
    },
    schemas: {
      CreateRequestInput: {
        type: "object",
        required: ["title"],
        properties: {
          title: { type: "string", minLength: 1, description: "Must not be blank after trimming." },
          description: { type: ["string", "null"], description: "Optional request details." }
        },
        additionalProperties: false
      },
      RequestDecisionInput: {
        type: "object",
        required: ["status"],
        properties: {
          status: { type: "string", enum: ["APPROVED", "REJECTED"] }
        },
        additionalProperties: true
      },
      ListRequestsQuery: {
        type: "object",
        properties: {
          page: { type: "integer", minimum: 1 },
          pageSize: { type: "integer", minimum: 1, maximum: 100 },
          status: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] },
          search: { type: "string", maxLength: 200 },
          sortOrder: { type: "string", enum: ["asc", "desc"] }
        },
        additionalProperties: true
      },
      RequestRecord: requestRecordSchema,
      PaginatedRequests: requestListSchema,
      Error: errorResponse,
      ConflictError: {
        type: "object",
        required: ["error", "currentStatus"],
        properties: {
          error: { type: "string" },
          currentStatus: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] }
        },
        additionalProperties: false
      },
      Health: {
        type: "object",
        required: ["status"],
        properties: {
          status: { type: "string", enum: ["ok", "ready", "not_ready"] },
          service: { type: "string" },
          dependencies: {
            type: "object",
            properties: {
              yugabyte: { type: "string", enum: ["ready", "unavailable"] },
              redis: { type: "string", enum: ["ready", "degraded"] }
            },
            additionalProperties: false
          },
          error: { type: "string" }
        },
        additionalProperties: false
      }
    }
  },
  paths: {
    "/api/requests": {
      get: {
        tags: ["Requests"],
        summary: "List requests",
        operationId: "listRequests",
        security: [{ KeycloakJwt: [] }],
        description: "EMPLOYEE may view only their own requests. APPROVER and ADMIN may view all requests.",
        parameters: [
          { $ref: "#/components/parameters/CorrelationId" },
          { name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, default: 1 } },
          { name: "pageSize", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 20 } },
          { name: "status", in: "query", required: false, schema: { type: "string", enum: ["PENDING", "APPROVED", "REJECTED"] } },
          { name: "search", in: "query", required: false, description: "Title substring, trimmed; maximum 200 characters.", schema: { type: "string", maxLength: 200 } },
          { name: "sortOrder", in: "query", required: false, schema: { type: "string", enum: ["asc", "desc"], default: "desc" } }
        ],
        responses: {
          "200": {
            description: "A page of requests and pagination metadata.",
            headers: apiSuccessHeaders,
            content: { "application/json": { schema: { $ref: "#/components/schemas/PaginatedRequests" } }
            }
          },
          "401": {
            description: "Missing, expired, malformed, or invalid JWT.",
            headers: { "WWW-Authenticate": { schema: { type: "string" } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          "403": {
            description: "Authenticated principal has no request-management role.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          ...commonResponses,
          "503": {
            description: "Database read circuit is open or rate limiting is unavailable in fail-closed mode. Retry after the indicated delay.",
            headers: { "Retry-After": { schema: { type: "integer", minimum: 1 } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } }
            }
          }
        }
      },
      post: {
        tags: ["Requests"],
        summary: "Create a request",
        operationId: "createRequest",
        security: [{ KeycloakJwt: [] }],
        description: "EMPLOYEE and ADMIN may create requests. created_by is taken from the token subject, never from client input.",
        parameters: [{ $ref: "#/components/parameters/CorrelationId" }],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/CreateRequestInput" } }
          }
        },
        responses: {
          "201": {
            description: "Created with database-generated ID and PENDING status.",
            headers: apiSuccessHeaders,
            content: { "application/json": { schema: { $ref: "#/components/schemas/RequestRecord" } }
            }
          },
          "401": {
            description: "Missing, expired, malformed, or invalid JWT.",
            headers: { "WWW-Authenticate": { schema: { type: "string" } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          "403": {
            description: "Authenticated principal lacks EMPLOYEE or ADMIN role.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          ...commonResponses,
          "503": {
            description: "Rate limiting is unavailable in fail-closed mode.",
            headers: { "Retry-After": { schema: { type: "integer", minimum: 1 } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } }
            }
          }
        }
      }
    },
    "/api/requests/{id}/status": {
      patch: {
        tags: ["Requests"],
        summary: "Approve or reject a pending request",
        operationId: "transitionRequestStatus",
        security: [{ KeycloakJwt: [] }],
        description: "APPROVER and ADMIN may decide requests. EMPLOYEE cannot decide. Only PENDING requests transition.",
        parameters: [
          { $ref: "#/components/parameters/CorrelationId" },
          { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }
        ],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/RequestDecisionInput" } }
          }
        },
        responses: {
          "200": {
            description: "The updated request.",
            headers: apiSuccessHeaders,
            content: { "application/json": { schema: { $ref: "#/components/schemas/RequestRecord" } }
            }
          },
          "401": {
            description: "Missing, expired, malformed, or invalid JWT.",
            headers: { "WWW-Authenticate": { schema: { type: "string" } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          "403": {
            description: "Authenticated principal lacks APPROVER or ADMIN role.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          ...commonResponses,
          "404": {
            description: "No request exists with this ID.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } }
            }
          },
          "409": {
            description: "The request was already decided.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ConflictError" } }
            }
          },
          "503": {
            description: "Rate limiting is unavailable in fail-closed mode.",
            headers: { "Retry-After": { schema: { type: "integer", minimum: 1 } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } }
            }
          }
        }
      }
    },
    "/health": {
      get: {
        tags: ["Health"],
        summary: "Legacy health check",
        operationId: "getHealth",
        responses: {
          "200": {
            description: "The API process is responding.",
            content: { "application/json": { schema: {
              type: "object",
              required: ["status", "service"],
              properties: { status: { const: "ok" }, service: { type: "string" } },
              additionalProperties: false
            } } }
          }
        }
      }
    },
    "/health/live": {
      get: {
        tags: ["Health"],
        summary: "Liveness check",
        operationId: "getLiveness",
        responses: {
          "200": {
            description: "The API process is alive.",
            content: { "application/json": { schema: {
              type: "object", required: ["status"],
              properties: { status: { const: "ok" } }, additionalProperties: false
            } } }
          }
        }
      }
    },
    "/health/ready": {
      get: {
        tags: ["Health"],
        summary: "Readiness check",
        operationId: "getReadiness",
        responses: {
          "200": {
            description: "YugabyteDB is available; Redis may be degraded because it is optional for API reads.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Health" } }
            }
          },
          "503": {
            description: "YugabyteDB is unavailable or its read circuit is open.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Health" } }
            }
          }
        }
      }
    },
    "/metrics": {
      get: {
        tags: ["Observability"],
        summary: "Prometheus metrics",
        operationId: "getMetrics",
        security: [{ KeycloakJwt: [] }, { MetricsScrapeToken: [] }],
        description: "Requires the ADMIN realm role or the private Prometheus scrape credential.",
        responses: {
          "200": {
            description: "Metrics in Prometheus exposition format.",
            content: { "text/plain": { schema: { type: "string" } }
            }
          },
          "401": {
            description: "Missing, expired, malformed, or invalid JWT or scrape credential.",
            headers: { "WWW-Authenticate": { schema: { type: "string" } } },
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          "403": {
            description: "Authenticated Keycloak principal must have the ADMIN realm role.",
            content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } }
          },
          "500": { description: "Metrics could not be collected." }
        }
      }
    },
    "/api-docs/openapi.json": {
      get: {
        tags: ["Documentation"],
        summary: "Get this OpenAPI document",
        operationId: "getOpenApiDocument",
        responses: {
          "200": {
            description: "OpenAPI 3.1.0 document.",
            content: { "application/json": { schema: { type: "object" } }
            }
          }
        }
      }
    }
  }
};
