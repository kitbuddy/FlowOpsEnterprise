import assert from "node:assert/strict";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createApp } from "../app";
import {
  ListRequestsQuery,
  PaginatedRequests,
  RequestDecision,
  RequestRecord,
  RequestRepository,
  TransitionRequestResult
} from "./request.types";
import { RequestService } from "./request.service";
import { RateLimitDecision, TokenBucketStore } from "../rate-limit/token-bucket";
import { testPrincipalMiddleware } from "../auth/auth.test-helpers";

const createdBy = "08f2e451-73de-4ac6-9b2d-42bc71c3a799";
const createdRequest: RequestRecord = {
  id: "541c9b23-f1b5-48a8-919a-f705ff82b619",
  title: "Access request",
  description: "Need access to the project",
  status: "PENDING",
  created_by: createdBy,
  created_at: new Date("2026-01-02T03:04:05.000Z"),
  updated_at: new Date("2026-01-02T03:04:05.000Z")
};

const unlimitedRateLimitStore: TokenBucketStore = {
  async consume(): Promise<RateLimitDecision> {
    return { allowed: true, remaining: 100, retryAfterSeconds: 0 };
  }
};

function createTestApp(service: RequestService): ReturnType<typeof createApp> {
  return createApp(service, unlimitedRateLimitStore, async () => undefined, testPrincipalMiddleware());
}

async function getServerBaseUrl(server: Server): Promise<string> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once("listening", resolve));
  }
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

class FakeRequestRepository implements RequestRepository {
  readonly inputs: Parameters<RequestRepository["create"]>[0][] = [];
  readonly listQueries: ListRequestsQuery[] = [];
  readonly transitions: Array<{ id: string; status: RequestDecision }> = [];
  transitionResult: TransitionRequestResult = {
    outcome: "updated",
    request: { ...createdRequest, status: "APPROVED" }
  };

  async create(input: Parameters<RequestRepository["create"]>[0]): Promise<RequestRecord> {
    this.inputs.push(input);
    return { ...createdRequest, ...input };
  }

  async list(query: ListRequestsQuery): Promise<PaginatedRequests> {
    this.listQueries.push(query);
    return {
      records: [createdRequest],
      pagination: {
        totalRecords: 41,
        totalPages: Math.ceil(41 / query.pageSize),
        page: query.page,
        pageSize: query.pageSize
      }
    };
  }

  async transitionStatus(id: string, status: RequestDecision): Promise<TransitionRequestResult> {
    this.transitions.push({ id, status });
    return this.transitionResult;
  }
}

describe("POST /api/requests", () => {
  const repository = new FakeRequestRepository();
  const server = createTestApp(new RequestService(repository)).listen(0, "127.0.0.1");
  let baseUrl: string;

  before(async () => {
    baseUrl = await getServerBaseUrl(server);
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("creates a request and returns HTTP 201 with PENDING status", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "  Access request  ",
        description: "Need access to the project"
      })
    });

    assert.equal(response.status, 201);
    const body = await response.json() as RequestRecord;
    assert.equal(body.id, createdRequest.id);
    assert.equal(body.status, "PENDING");
    assert.deepEqual(repository.inputs.at(-1), {
      title: "Access request",
      description: "Need access to the project",
      created_by: createdBy
    });
  });

  it("allows an omitted description", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Access request" })
    });

    assert.equal(response.status, 201);
    assert.equal(repository.inputs.at(-1)?.description, null);
  });

  it("rejects an empty title", async () => {
    const countBefore = repository.inputs.length;
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "  ", description: "Details" })
    });

    assert.equal(response.status, 400);
    assert.equal(repository.inputs.length, countBefore);
    assert.deepEqual(await response.json(), { error: "title must be a non-empty string" });
  });

  it("rejects malformed JSON", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{invalid"
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "Request body must contain valid JSON" });
  });

  it("rejects non-string descriptions", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Access request", description: 42 })
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "description must be a string or null" });
  });

  it("rejects client-supplied creator identity", async () => {
    const response = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Access request", created_by: createdBy })
    });

    assert.equal(response.status, 400);
    assert.match((await response.json() as { error: string }).error, /additional properties/);
  });

  it("returns a safe server error if request persistence fails", async () => {
    const failingRepository: RequestRepository = {
      async create(): Promise<RequestRecord> {
        throw new Error("database details must not be exposed");
      },
      async list(): Promise<PaginatedRequests> {
        throw new Error("database details must not be exposed");
      },
      async transitionStatus(): Promise<TransitionRequestResult> {
        throw new Error("database details must not be exposed");
      }
    };
    const failingService = new RequestService(failingRepository);
    const failureServer = createTestApp(failingService).listen(0, "127.0.0.1");
    try {
      const failureBaseUrl = await getServerBaseUrl(failureServer);
      const response = await fetch(`${failureBaseUrl}/api/requests`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "Access request" })
      });

      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "Internal server error" });
    } finally {
      await new Promise<void>((resolve, reject) => {
        failureServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe("GET /api/requests", () => {
  const repository = new FakeRequestRepository();
  const server = createTestApp(new RequestService(repository)).listen(0, "127.0.0.1");
  let baseUrl: string;

  before(async () => {
    baseUrl = await getServerBaseUrl(server);
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("uses default pagination and returns records with metadata", async () => {
    const response = await fetch(`${baseUrl}/api/requests`);

    assert.equal(response.status, 200);
    const body = await response.json() as {
      records: Array<{ id: string; created_at: string }>;
      pagination: PaginatedRequests["pagination"];
    };
    assert.deepEqual(body.pagination, {
      totalRecords: 41,
      totalPages: 3,
      page: 1,
      pageSize: 20
    });
    assert.equal(body.records.length, 1);
    assert.equal(body.records[0]?.id, createdRequest.id);
    assert.equal(body.records[0]?.created_at, createdRequest.created_at.toISOString());
    assert.deepEqual(repository.listQueries.at(-1), {
      page: 1,
      pageSize: 20,
      status: undefined,
      search: undefined,
      sortOrder: "desc"
    });
  });

  it("passes pagination, status, title search, and sort order to the service", async () => {
    const response = await fetch(
      `${baseUrl}/api/requests?page=2&pageSize=10&status=APPROVED&search=budget&sortOrder=asc`
    );

    assert.equal(response.status, 200);
    const body = await response.json() as PaginatedRequests;
    assert.deepEqual(body.pagination, {
      totalRecords: 41,
      totalPages: 5,
      page: 2,
      pageSize: 10
    });
    assert.deepEqual(repository.listQueries.at(-1), {
      page: 2,
      pageSize: 10,
      status: "APPROVED",
      search: "budget",
      sortOrder: "asc"
    });
  });

  it("rejects malformed or repeated pagination parameters", async () => {
    for (const query of ["page=0", "page=1.5", "page=1&page=2", "pageSize=101"]) {
      const response = await fetch(`${baseUrl}/api/requests?${query}`);
      assert.equal(response.status, 400, query);
    }
  });

  it("rejects unsupported status and sort order", async () => {
    for (const query of ["status=UNKNOWN", "sortOrder=random"]) {
      const response = await fetch(`${baseUrl}/api/requests?${query}`);
      assert.equal(response.status, 400, query);
    }
  });

  it("rejects non-string and overlong search terms", async () => {
    const nonString = await fetch(`${baseUrl}/api/requests?search%5Bvalue%5D=budget`);
    const overlong = await fetch(`${baseUrl}/api/requests?search=${"a".repeat(201)}`);

    assert.equal(nonString.status, 400);
    assert.equal(overlong.status, 400);
  });

  it("returns a safe server error if listing fails", async () => {
    const failingRepository: RequestRepository = {
      async create(): Promise<RequestRecord> {
        throw new Error("database details must not be exposed");
      },
      async list(): Promise<PaginatedRequests> {
        throw new Error("database details must not be exposed");
      },
      async transitionStatus(): Promise<TransitionRequestResult> {
        throw new Error("database details must not be exposed");
      }
    };
    const failureServer = createTestApp(new RequestService(failingRepository)).listen(0, "127.0.0.1");
    try {
      const failureBaseUrl = await getServerBaseUrl(failureServer);
      const response = await fetch(`${failureBaseUrl}/api/requests`);

      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: "Internal server error" });
    } finally {
      await new Promise<void>((resolve, reject) => {
        failureServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe("PATCH /api/requests/:id/status", () => {
  const repository = new FakeRequestRepository();
  const server = createTestApp(new RequestService(repository)).listen(0, "127.0.0.1");
  let baseUrl: string;

  before(async () => {
    baseUrl = await getServerBaseUrl(server);
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("transitions status and returns the updated request", async () => {
    const response = await fetch(`${baseUrl}/api/requests/${createdRequest.id}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });

    assert.equal(response.status, 200);
    const body = await response.json() as RequestRecord;
    assert.equal(body.status, "APPROVED");
    assert.deepEqual(repository.transitions.at(-1), {
      id: createdRequest.id,
      status: "APPROVED"
    });
  });

  it("allows transition to REJECTED", async () => {
    repository.transitionResult = {
      outcome: "updated",
      request: { ...createdRequest, status: "REJECTED" }
    };
    const response = await fetch(`${baseUrl}/api/requests/${createdRequest.id}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "REJECTED" })
    });

    assert.equal(response.status, 200);
    assert.equal((await response.json() as RequestRecord).status, "REJECTED");
  });

  it("rejects invalid UUIDs and statuses", async () => {
    const invalidId = await fetch(`${baseUrl}/api/requests/not-a-uuid/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });
    const invalidStatus = await fetch(`${baseUrl}/api/requests/${createdRequest.id}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "PENDING" })
    });

    assert.equal(invalidId.status, 400);
    assert.deepEqual(await invalidId.json(), { error: "id must be a valid UUID" });
    assert.equal(invalidStatus.status, 400);
    assert.deepEqual(await invalidStatus.json(), {
      error: "status must be APPROVED or REJECTED"
    });
  });

  it("returns 404 when the request does not exist", async () => {
    repository.transitionResult = { outcome: "not_found" };
    const response = await fetch(`${baseUrl}/api/requests/${createdRequest.id}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "Request not found" });
  });

  it("returns 409 when the request is no longer pending", async () => {
    repository.transitionResult = { outcome: "conflict", currentStatus: "REJECTED" };
    const response = await fetch(`${baseUrl}/api/requests/${createdRequest.id}/status`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });

    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: "Request status can only be changed while it is PENDING",
      currentStatus: "REJECTED"
    });
  });
});
