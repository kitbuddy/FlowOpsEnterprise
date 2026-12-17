import assert from "node:assert/strict";
import { createServer, Server as HttpServer } from "node:http";
import { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { io as createSocketClient, Socket } from "socket.io-client";
import { createApp } from "../app";
import { RequestRecord, RequestRepository } from "../requests/request.types";
import { RequestService } from "../requests/request.service";
import { RateLimitDecision, TokenBucketStore } from "../rate-limit/token-bucket";
import { RequestSocketServer } from "./request-socket.server";
import { RequestUpdatedEvent } from "./request-update.types";
import { createAuthenticationMiddleware } from "../auth/auth.middleware";

const integrationEnabled = process.env.RUN_REALTIME_INTEGRATION_TESTS === "1";
const audience = "flowops-api";
const subject = "08f2e451-73de-4ac6-9b2d-42bc71c3a799";
const otherSubject = "7bdc02af-dbbc-4156-b7b6-c174aa9c05e4";

class FakeRequestRepository implements RequestRepository {
  async create(input: Parameters<RequestRepository["create"]>[0]): Promise<RequestRecord> {
    const now = new Date();
    return {
      id: "541c9b23-f1b5-48a8-919a-f705ff82b619",
      title: input.title,
      description: input.description ?? null,
      status: "PENDING",
      created_by: input.created_by,
      created_at: now,
      updated_at: now
    };
  }

  async list() {
    return {
      records: [],
      pagination: { totalRecords: 0, totalPages: 0, page: 1, pageSize: 20 }
    };
  }

  async transitionStatus() {
    return { outcome: "not_found" as const };
  }
}

const unlimitedRateLimitStore: TokenBucketStore = {
  async consume(): Promise<RateLimitDecision> {
    return { allowed: true, remaining: 100, retryAfterSeconds: 0 };
  }
};

describe("RequestSocketServer Redis adapter", { skip: !integrationEnabled }, () => {
  let jwksServer: HttpServer;
  let firstHttpServer: HttpServer;
  let secondHttpServer: HttpServer;
  let firstRealtime: RequestSocketServer;
  let secondRealtime: RequestSocketServer;
  let token: string;
  let employeeToken: string;
  let otherEmployeeToken: string;
  let issuer: string;
  let jwksUrl: string;
  let clients: Socket[];

  before(async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "socket-test-key";
    jwk.alg = "RS256";
    jwk.use = "sig";
    jwksServer = createServer((_request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ keys: [jwk] }));
    });
    const jwksAddress = await listen(jwksServer);
    issuer = `http://localhost:${jwksAddress.port}/realms/test`;
    jwksUrl = `http://localhost:${jwksAddress.port}/certs`;
    token = await new SignJWT({ realm_access: { roles: ["ADMIN"] } })
      .setProtectedHeader({ alg: "RS256", kid: "socket-test-key" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(subject)
      .setExpirationTime("2m")
      .sign(privateKey);
    employeeToken = await createToken(privateKey, issuer, audience, subject, ["EMPLOYEE"]);
    otherEmployeeToken = await createToken(privateKey, issuer, audience, otherSubject, ["EMPLOYEE"]);

    const options = {
      issuer,
      audience,
      jwksUrl,
      redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
      allowedOrigin: "http://localhost:4200"
    };
    const restAuthentication = createAuthenticationMiddleware({
      issuer,
      audience,
      jwksUrl
    });
    firstHttpServer = createServer();
    secondHttpServer = createServer();
    firstRealtime = new RequestSocketServer(firstHttpServer, options);
    secondRealtime = new RequestSocketServer(secondHttpServer, options);
    const firstApp = createApp(
      new RequestService(new FakeRequestRepository(), undefined, firstRealtime),
      unlimitedRateLimitStore,
      async () => undefined,
      restAuthentication
    );
    const secondApp = createApp(
      new RequestService(new FakeRequestRepository(), undefined, secondRealtime),
      unlimitedRateLimitStore,
      async () => undefined,
      restAuthentication
    );
    firstHttpServer.on("request", firstApp);
    secondHttpServer.on("request", secondApp);
    await Promise.all([firstRealtime.start(), secondRealtime.start()]);
    await Promise.all([listen(firstHttpServer), listen(secondHttpServer)]);
    clients = [];
  });

  after(async () => {
    await Promise.all((clients ?? []).map(disconnect));
    await Promise.all([firstRealtime?.close(), secondRealtime?.close()]);
    await Promise.all([
      close(firstHttpServer),
      close(secondHttpServer),
      close(jwksServer)
    ]);
  });

  it("authenticates clients and broadcasts committed updates across two API instances", async () => {
    const firstUrl = addressUrl(firstHttpServer);
    const secondUrl = addressUrl(secondHttpServer);
    const firstClient = connect(firstUrl, token);
    const secondClient = connect(secondUrl, token);
    clients.push(firstClient, secondClient);
    await Promise.all([waitForConnect(firstClient), waitForConnect(secondClient)]);

    const firstEventPromise = waitForUpdate(firstClient);
    const secondEventPromise = waitForUpdate(secondClient);
    const response = await fetch(`${firstUrl}/api/requests`, {
      method: "POST",
      body: JSON.stringify({
        title: "Socket integration test"
      }),
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`
      }
    });
    assert.equal(response.status, 201);

    const [firstEvent, secondEvent] = await Promise.all([
      firstEventPromise,
      secondEventPromise
    ]);
    assert.equal(firstEvent.eventId, secondEvent.eventId);
    assert.equal(firstEvent.request.status, "PENDING");
    assert.equal(secondEvent.request.id, firstEvent.request.id);
  });

  it("rejects clients without a valid identity-provider token", async () => {
    const client = createSocketClient(addressUrl(firstHttpServer), {
      autoConnect: false,
      reconnection: false,
      auth: { token: "invalid-token" },
      transports: ["websocket"]
    });
    clients.push(client);
    const error = new Promise<Error>((resolve) => client.once("connect_error", resolve));
    client.connect();
    const result = await error;
    assert.equal(result.message, "unauthorized");
    assert.equal(client.connected, false);
  });

  it("rejects browser handshakes from unapproved origins", async () => {
    const client = createSocketClient(addressUrl(firstHttpServer), {
      autoConnect: false,
      auth: { token },
      extraHeaders: { Origin: "https://untrusted.example" },
      reconnection: false,
      transports: ["websocket"]
    });
    clients.push(client);
    const error = new Promise<Error>((resolve) => client.once("connect_error", resolve));
    client.connect();
    await error;
    assert.equal(client.connected, false);
  });

  it("only sends employee real-time updates to the request owner", async () => {
    const owner = connect(addressUrl(firstHttpServer), employeeToken);
    const unrelated = connect(addressUrl(secondHttpServer), otherEmployeeToken);
    clients.push(owner, unrelated);
    await Promise.all([waitForConnect(owner), waitForConnect(unrelated)]);

    const ownerUpdate = waitForUpdate(owner);
    const unrelatedUpdate = waitForUpdate(unrelated, 300);
    const response = await fetch(`${addressUrl(firstHttpServer)}/api/requests`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${employeeToken}`
      },
      body: JSON.stringify({ title: "Owner-only socket update" })
    });
    assert.equal(response.status, 201);
    const event = await ownerUpdate;
    assert.equal(event.request.created_by, subject);
    await assert.rejects(unrelatedUpdate, /Request update timed out/);
  });
});

function connect(url: string, accessToken: string): Socket {
  return createSocketClient(url, {
    autoConnect: false,
    auth: { token: accessToken },
    reconnection: false,
    transports: ["websocket"]
  }).connect();
}

function disconnect(client: Socket): Promise<void> {
  if (!client.connected) {
    client.disconnect();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    client.once("disconnect", () => resolve());
    client.disconnect();
  });
}

function waitForConnect(client: Socket): Promise<void> {
  if (client.connected) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Socket connection timed out")), 5_000);
    client.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    client.once("connect_error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function waitForUpdate(client: Socket, timeoutMs = 5_000): Promise<RequestUpdatedEvent> {
  return new Promise((resolve, reject) => {
    const onUpdate = (event: RequestUpdatedEvent) => {
      clearTimeout(timer);
      client.off("request.updated", onUpdate);
      resolve(event);
    };
    const timer = setTimeout(() => {
      client.off("request.updated", onUpdate);
      reject(new Error("Request update timed out"));
    }, timeoutMs);
    client.once("request.updated", onUpdate);
  });
}

async function createToken(
  privateKey: Awaited<ReturnType<typeof generateKeyPair>>["privateKey"],
  issuer: string,
  audience: string,
  sub: string,
  roles: string[]
): Promise<string> {
  return new SignJWT({ realm_access: { roles } })
    .setProtectedHeader({ alg: "RS256", kid: "socket-test-key" })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(sub)
    .setExpirationTime("2m")
    .sign(privateKey);
}

async function listen(server: HttpServer): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address;
}

function addressUrl(server: HttpServer): string {
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: HttpServer | undefined): Promise<void> {
  if (!server?.listening) return;
  await new Promise<void>((resolve, reject) => server.close((error) =>
    error ? reject(error) : resolve()
  ));
}
