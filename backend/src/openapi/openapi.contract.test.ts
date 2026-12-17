import assert from "node:assert/strict";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createApp } from "../app";
import { RateLimitDecision, TokenBucketStore } from "../rate-limit/token-bucket";
import { RequestService } from "../requests/request.service";
import {
  ListRequestsQuery,
  PaginatedRequests,
  RequestDecision,
  RequestRecord,
  RequestRepository,
  TransitionRequestResult
} from "../requests/request.types";
import { openApiSpec } from "./openapi";
import { validateOpenApiSchema } from "./schema-validation";
import { testPrincipalMiddleware } from "../auth/auth.test-helpers";

const requestId = "541c9b23-f1b5-48a8-919a-f705ff82b619";
const createdBy = "08f2e451-73de-4ac6-9b2d-42bc71c3a799";
const record: RequestRecord = {
  id: requestId,
  title: "Access request",
  description: "Need access",
  status: "PENDING",
  created_by: createdBy,
  created_at: new Date("2026-01-02T03:04:05.000Z"),
  updated_at: new Date("2026-01-02T03:04:05.000Z")
};

class ContractRepository implements RequestRepository {
  transitionResult: TransitionRequestResult = {
    outcome: "updated",
    request: { ...record, status: "APPROVED" }
  };

  async create(input: Parameters<RequestRepository["create"]>[0]): Promise<RequestRecord> {
    return { ...record, ...input };
  }

  async list(query: ListRequestsQuery): Promise<PaginatedRequests> {
    return {
      records: [record],
      pagination: {
        totalRecords: 1,
        totalPages: 1,
        page: query.page,
        pageSize: query.pageSize
      }
    };
  }

  async transitionStatus(_id: string, _status: RequestDecision): Promise<TransitionRequestResult> {
    return this.transitionResult;
  }
}

function createRateLimitStore(
  allowed = true
): TokenBucketStore {
  return {
    async consume(): Promise<RateLimitDecision> {
      return {
        allowed,
        remaining: allowed ? 99 : 0,
        retryAfterSeconds: allowed ? 0 : 7
      };
    }
  };
}

async function baseUrl(server: Server): Promise<string> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once("listening", resolve));
  }
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function assertContractResponse(
  response: Response,
  schemaName: string
): Promise<unknown> {
  const body: unknown = await response.json();
  assert.deepEqual(validateOpenApiSchema(schemaName, body), []);
  return body;
}

describe("OpenAPI 3.1 and Swagger UI", () => {
  const repository = new ContractRepository();
  const service = new RequestService(repository);
  const server = createApp(
    service,
    createRateLimitStore(),
    async () => undefined,
    testPrincipalMiddleware()
  )
    .listen(0, "127.0.0.1");
  let url: string;

  before(async () => {
    url = await baseUrl(server);
  });

  after(async () => {
    await closeServer(server);
  });

  it("serves the OpenAPI 3.1 document and interactive Swagger UI", async () => {
    const specResponse = await fetch(`${url}/api-docs/openapi.json`);
    assert.equal(specResponse.status, 200);
    const document = await specResponse.json() as typeof openApiSpec;
    assert.equal(document.openapi, "3.1.0");
    assert.ok(document.paths["/api/requests"]);
    assert.ok(document.paths["/api/requests/{id}/status"]);
    assert.equal(document.components.securitySchemes.KeycloakJwt.scheme, "bearer");
    assert.match(document.info.description, /All request-management and metrics endpoints require a Keycloak access token/);
    assert.deepEqual(document.paths["/api/requests"].get.security, [{ KeycloakJwt: [] }]);

    const uiResponse = await fetch(`${url}/api-docs/`);
    assert.equal(uiResponse.status, 200);
    assert.match(uiResponse.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await uiResponse.text(), /swagger-ui/);
  });

  it("validates request inputs and successful response bodies against the contract", async () => {
    const createResponse = await fetch(`${url}/api/requests`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "X-Correlation-ID": "contract.test-1"
      },
      body: JSON.stringify({
        title: "Access request",
        description: "Need access"
      })
    });
    assert.equal(createResponse.status, 201);
    assert.equal(createResponse.headers.get("X-Correlation-ID"), "contract.test-1");
    await assertContractResponse(createResponse, "RequestRecord");

    const invalidCreate = await fetch(`${url}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Request with forged owner", created_by: createdBy })
    });
    assert.equal(invalidCreate.status, 400);
    await assertContractResponse(invalidCreate, "Error");

    const listResponse = await fetch(`${url}/api/requests?page=1&pageSize=10`);
    assert.equal(listResponse.status, 200);
    await assertContractResponse(listResponse, "PaginatedRequests");

    const invalidList = await fetch(`${url}/api/requests?pageSize=101`);
    assert.equal(invalidList.status, 400);
    await assertContractResponse(invalidList, "Error");
  });

  it("validates status transition success, not-found, and conflict responses", async () => {
    const updated = await fetch(`${url}/api/requests/${requestId}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });
    assert.equal(updated.status, 200);
    await assertContractResponse(updated, "RequestRecord");

    repository.transitionResult = { outcome: "not_found" };
    const notFound = await fetch(`${url}/api/requests/${requestId}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });
    assert.equal(notFound.status, 404);
    await assertContractResponse(notFound, "Error");

    repository.transitionResult = { outcome: "conflict", currentStatus: "REJECTED" };
    const conflict = await fetch(`${url}/api/requests/${requestId}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });
    assert.equal(conflict.status, 409);
    await assertContractResponse(conflict, "ConflictError");
  });

  it("documents bearer authentication while preserving correlation IDs", async () => {
    const response = await fetch(`${url}/api/requests`);
    assert.equal(response.status, 200);
    assert.ok(response.headers.get("X-Correlation-ID"));
    assert.equal(response.headers.get("WWW-Authenticate"), null);
  });
});

describe("OpenAPI rate-limit error contract", () => {
  const server = createApp(
    new RequestService(new ContractRepository()),
    createRateLimitStore(false),
    async () => undefined,
    testPrincipalMiddleware()
  ).listen(0, "127.0.0.1");
  let url: string;

  before(async () => {
    url = await baseUrl(server);
  });

  after(async () => {
    await closeServer(server);
  });

  it("returns a schema-valid 429 with Retry-After", async () => {
    const response = await fetch(`${url}/api/requests`);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "7");
    await assertContractResponse(response, "Error");
  });
});
