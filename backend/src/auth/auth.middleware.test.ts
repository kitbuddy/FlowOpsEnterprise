import assert from "node:assert/strict";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, generateSecret, SignJWT } from "jose";
import { createApp } from "../app";
import { RequestService } from "../requests/request.service";
import {
  ListRequestsQuery,
  PaginatedRequests,
  RequestDecision,
  RequestRecord,
  RequestRepository,
  TransitionRequestResult
} from "../requests/request.types";
import { RateLimitDecision, TokenBucketStore } from "../rate-limit/token-bucket";
import { createAuthenticationMiddleware } from "./auth.middleware";

const employeeId = "08f2e451-73de-4ac6-9b2d-42bc71c3a799";
const otherEmployeeId = "7bdc02af-dbbc-4156-b7b6-c174aa9c05e4";
const requestId = "541c9b23-f1b5-48a8-919a-f705ff82b619";

const records: RequestRecord[] = [
  {
    id: requestId,
    title: "Employee request",
    description: null,
    status: "PENDING",
    created_by: employeeId,
    created_at: new Date("2026-01-02T03:04:05.000Z"),
    updated_at: new Date("2026-01-02T03:04:05.000Z")
  },
  {
    id: "c7095074-435f-44ec-82c2-095f48d4ad63",
    title: "Another employee request",
    description: null,
    status: "PENDING",
    created_by: otherEmployeeId,
    created_at: new Date("2026-01-03T03:04:05.000Z"),
    updated_at: new Date("2026-01-03T03:04:05.000Z")
  }
];

class AuthorizationRepository implements RequestRepository {
  readonly listQueries: ListRequestsQuery[] = [];
  readonly created: RequestRecord[] = [];

  async create(input: Parameters<RequestRepository["create"]>[0]): Promise<RequestRecord> {
    const request = { ...records[0]!, ...input };
    this.created.push(request);
    return request;
  }

  async list(query: ListRequestsQuery): Promise<PaginatedRequests> {
    this.listQueries.push(query);
    const matching = query.ownerId
      ? records.filter((request) => request.created_by === query.ownerId)
      : records;
    return {
      records: matching,
      pagination: {
        totalRecords: matching.length,
        totalPages: matching.length ? 1 : 0,
        page: query.page,
        pageSize: query.pageSize
      }
    };
  }

  async transitionStatus(_id: string, status: RequestDecision): Promise<TransitionRequestResult> {
    return { outcome: "updated", request: { ...records[0]!, status } };
  }
}

const allowRateLimit: TokenBucketStore = {
  async consume(): Promise<RateLimitDecision> {
    return { allowed: true, remaining: 99, retryAfterSeconds: 0 };
  }
};

describe("Keycloak REST authentication and RBAC", () => {
  let jwksServer: Server;
  let apiServer: Server;
  let baseUrl: string;
  let issuer: string;
  let privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
  let repository: AuthorizationRepository;

  before(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const jwk = await exportJWK(keys.publicKey);
    jwk.kid = "rest-auth-test-key";
    jwk.alg = "RS256";
    jwk.use = "sig";
    jwksServer = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ keys: [jwk] }));
    });
    const jwksAddress = await listen(jwksServer);
    issuer = `http://localhost:${jwksAddress.port}/realms/flowops-test`;
    const options = {
      issuer,
      audience: "flowops-api",
      jwksUrl: `http://localhost:${jwksAddress.port}/certs`
    };
    repository = new AuthorizationRepository();
    apiServer = createApp(
      new RequestService(repository),
      allowRateLimit,
      async () => undefined,
      createAuthenticationMiddleware(options)
    ).listen(0, "127.0.0.1");
    baseUrl = addressUrl(await listen(apiServer));
  });

  after(async () => {
    await close(apiServer);
    await close(jwksServer);
  });

  async function accessToken(
    roles: string[],
    subject = employeeId,
    overrides: { issuer?: string; audience?: string; expiry?: string; algorithm?: string } = {}
  ): Promise<string> {
    const algorithm = overrides.algorithm ?? "RS256";
    const signingKey = algorithm === "RS256" ? privateKey : await generateSecret("HS256");
    return new SignJWT({ realm_access: { roles } })
      .setProtectedHeader({ alg: algorithm, kid: "rest-auth-test-key" })
      .setIssuer(overrides.issuer ?? issuer)
      .setAudience(overrides.audience ?? "flowops-api")
      .setSubject(subject)
      .setExpirationTime(overrides.expiry ?? "2m")
      .sign(signingKey);
  }

  it("keeps health and documentation public but rejects missing and invalid REST tokens", async () => {
    const health = await fetch(`${baseUrl}/health/live`);
    assert.equal(health.status, 200);
    const docs = await fetch(`${baseUrl}/api-docs/openapi.json`);
    assert.equal(docs.status, 200);

    const missing = await fetch(`${baseUrl}/api/requests`);
    assert.equal(missing.status, 401);
    assert.equal(missing.headers.get("www-authenticate"), 'Bearer realm="flowops-api"');
    assert.deepEqual(await missing.json(), { error: "Unauthorized" });

    const invalid = await fetch(`${baseUrl}/api/requests`, {
      headers: { authorization: "Bearer not-a-jwt" }
    });
    assert.equal(invalid.status, 401);
    assert.deepEqual(await invalid.json(), { error: "Unauthorized" });
  });

  it("enforces issuer, audience, algorithm, and expiration checks", async () => {
    const invalidTokens = [
      await accessToken(["EMPLOYEE"], employeeId, { issuer: "http://localhost:1/other" }),
      await accessToken(["EMPLOYEE"], employeeId, { audience: "other-api" }),
      await accessToken(["EMPLOYEE"], employeeId, { expiry: "0s" }),
      await accessToken(["EMPLOYEE"], employeeId, { algorithm: "HS256" })
    ];
    for (const token of invalidTokens) {
      const response = await fetch(`${baseUrl}/api/requests`, {
        headers: { authorization: `Bearer ${token}` }
      });
      assert.equal(response.status, 401);
    }
  });

  it("derives created_by from the token and scopes employee reads to the subject", async () => {
    const token = await accessToken(["EMPLOYEE"]);
    const create = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ title: "Employee-owned request", created_by: otherEmployeeId })
    });
    assert.equal(create.status, 400);

    const successfulCreate = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ title: "Employee-owned request" })
    });
    assert.equal(successfulCreate.status, 201);
    assert.equal((await successfulCreate.json() as RequestRecord).created_by, employeeId);
    assert.equal(repository.created.at(-1)?.created_by, employeeId);

    const list = await fetch(`${baseUrl}/api/requests`, {
      headers: { authorization: `Bearer ${token}` }
    });
    const result = await list.json() as PaginatedRequests;
    assert.equal(list.status, 200);
    assert.deepEqual(result.records.map((request) => request.created_by), [employeeId]);
    assert.equal(repository.listQueries.at(-1)?.ownerId, employeeId);
  });

  it("allows APPROVER to view and decide all requests but not create", async () => {
    const token = await accessToken(["APPROVER"]);
    const list = await fetch(`${baseUrl}/api/requests`, {
      headers: { authorization: `Bearer ${token}` }
    });
    const body = await list.json() as PaginatedRequests;
    assert.equal(list.status, 200);
    assert.equal(body.records.length, 2);
    assert.equal(repository.listQueries.at(-1)?.ownerId, undefined);

    const create = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Not allowed" })
    });
    assert.equal(create.status, 403);

    const decision = await fetch(`${baseUrl}/api/requests/${requestId}/status`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "APPROVED" })
    });
    assert.equal(decision.status, 200);
  });

  it("returns 403 for employees attempting decisions and allows ADMIN metrics", async () => {
    const employeeToken = await accessToken(["EMPLOYEE"]);
    const forbidden = await fetch(`${baseUrl}/api/requests/${requestId}/status`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${employeeToken}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "REJECTED" })
    });
    assert.equal(forbidden.status, 403);

    const noRoleToken = await accessToken([]);
    const noRole = await fetch(`${baseUrl}/api/requests`, {
      headers: { authorization: `Bearer ${noRoleToken}` }
    });
    assert.equal(noRole.status, 403);

    const adminToken = await accessToken(["ADMIN"]);
    const adminCreate = await fetch(`${baseUrl}/api/requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ title: "Administrator request" })
    });
    assert.equal(adminCreate.status, 201);

    const metrics = await fetch(`${baseUrl}/metrics`, {
      headers: { authorization: `Bearer ${adminToken}` }
    });
    assert.equal(metrics.status, 200);
    assert.match(metrics.headers.get("content-type") ?? "", /text\/plain/);
  });
});

async function listen(server: Server): Promise<AddressInfo> {
  if (!server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
  }
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address;
}

function addressUrl(address: AddressInfo): string {
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) =>
    error ? reject(error) : resolve()
  ));
}
