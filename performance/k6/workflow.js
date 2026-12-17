import http from "k6/http";
import { check, sleep } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const unexpectedHttpErrors = new Rate("unexpected_http_errors");
const businessErrors = new Rate("business_errors");
const http429Rate = new Rate("http_429_rate");
const completedWorkflows = new Counter("completed_request_workflows");
const cachedListDuration = new Trend("cached_request_list_duration_ms");
const uncachedListDuration = new Trend("uncached_request_list_duration_ms");

const apiBaseUrl = (__ENV.API_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const tokenUrl = __ENV.KEYCLOAK_TOKEN_URL ||
  "http://localhost:8080/realms/flowops/protocol/openid-connect/token";
const clientId = __ENV.KEYCLOAK_CLIENT_ID || "flowops-angular";
const vus = positiveInteger(__ENV.K6_VUS, 1, "K6_VUS");
const iterationsPerVu = positiveInteger(__ENV.K6_ITERATIONS_PER_VU, 1, "K6_ITERATIONS_PER_VU");

export const options = {
  scenarios: {
    authenticated_request_workflow: {
      executor: "per-vu-iterations",
      vus,
      iterations: iterationsPerVu,
      maxDuration: __ENV.K6_MAX_DURATION || "10m"
    }
  },
  thresholds: {
    "http_req_duration{service:flowops-api}": ["p(95)<500", "p(99)<1000"],
    cached_request_list_duration_ms: ["p(95)<500"],
    uncached_request_list_duration_ms: ["p(95)<500"],
    unexpected_http_errors: ["rate<0.01"],
    business_errors: ["rate<0.01"],
    checks: ["rate==1"]
  }
};

let vuTokens;

export function setup() {
  assertLocalTargets();
  const runId = (__ENV.TEST_RUN_ID || `k6-${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(runId)) {
    throw new Error("TEST_RUN_ID must contain only letters, digits, dot, underscore, or hyphen (max 64)");
  }

  return {
    runId,
    employee: fetchToken(
      requiredEnv("FLOWOPS_EMPLOYEE_USERNAME"),
      requiredEnv("FLOWOPS_EMPLOYEE_PASSWORD")
    ),
    approver: fetchToken(
      requiredEnv("FLOWOPS_APPROVER_USERNAME"),
      requiredEnv("FLOWOPS_APPROVER_PASSWORD")
    )
  };
}

export default function (data) {
  if (!vuTokens) {
    vuTokens = { employee: data.employee, approver: data.approver };
  }

  const title = `${data.runId}-vu${__VU}-iter${__ITER}`;
  const initialList = apiRequest(
    "GET",
    `/api/requests?page=1&pageSize=10&status=PENDING&search=${encodeURIComponent(data.runId)}`,
    tokenFor("employee"),
    null,
    "pending filtered request list"
  );
  if (!requireSuccess(initialList)) return;
  verifyList(initialList, "pending filtered list");

  const created = apiRequest(
    "POST",
    "/api/requests",
    tokenFor("employee"),
    { title, description: "Isolated Grafana k6 performance-test request" },
    "create request"
  );
  if (!requireSuccess(created)) return;

  const createdBody = jsonBody(created);
  businessCheck(
    "created request has an ID and PENDING status",
    Boolean(createdBody && typeof createdBody.id === "string" && createdBody.status === "PENDING")
  );
  if (!createdBody || typeof createdBody.id !== "string" || createdBody.status !== "PENDING") return;

  const decision = __VU % 2 === 0 ? "REJECTED" : "APPROVED";
  const transitioned = apiRequest(
    "PATCH",
    `/api/requests/${encodeURIComponent(createdBody.id)}/status`,
    tokenFor("approver"),
    { status: decision },
    `${decision.toLowerCase()} request`
  );
  if (!requireSuccess(transitioned)) return;
  const transitionedBody = jsonBody(transitioned);
  businessCheck(
    "request transition matches the requested decision",
    Boolean(transitionedBody && transitionedBody.id === createdBody.id && transitionedBody.status === decision)
  );
  if (!transitionedBody || transitionedBody.status !== decision) return;

  const filteredPath = `/api/requests?page=1&pageSize=10&status=${decision}&search=${encodeURIComponent(title)}`;
  const filtered = apiRequest(
    "GET",
    filteredPath,
    tokenFor("approver"),
    null,
    "search and status-filter request list"
  );
  if (!requireSuccess(filtered)) return;
  const filteredBody = verifyList(filtered, "search and status-filtered list");
  businessCheck(
    "filtered list contains the transitioned request",
    Boolean(filteredBody && filteredBody.records.some((record) =>
      record.id === createdBody.id && record.status === decision
    ))
  );
  if (!filteredBody || !filteredBody.records.some((record) => record.id === createdBody.id)) return;

  const cached = apiRequest(
    "GET",
    filteredPath,
    tokenFor("approver"),
    null,
    "cached request list",
    "hit-candidate"
  );
  if (!requireSuccess(cached)) return;
  cachedListDuration.add(cached.timings.duration);
  verifyList(cached, "repeat request list");

  const uniqueSearch = `${data.runId}-uncached-vu${__VU}-iter${__ITER}`;
  const uncached = apiRequest(
    "GET",
    `/api/requests?page=1&pageSize=10&sortOrder=desc&search=${encodeURIComponent(uniqueSearch)}`,
    tokenFor("approver"),
    null,
    "unique-search request list",
    "miss-candidate"
  );
  if (!requireSuccess(uncached)) return;
  uncachedListDuration.add(uncached.timings.duration);
  const uncachedBody = verifyList(uncached, "unique-search list");
  businessCheck(
    "unique search returns no unrelated request",
    Boolean(uncachedBody && uncachedBody.records.length === 0)
  );

  completedWorkflows.add(1);
  sleep(0.1);
}

function apiRequest(method, path, token, body, name, cacheCandidate = "none") {
  const response = http.request(
    method,
    `${apiBaseUrl}${path}`,
    body === null ? null : JSON.stringify(body),
    {
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === null ? {} : { "Content-Type": "application/json" })
      },
      tags: { service: "flowops-api", name, cache_candidate: cacheCandidate }
    }
  );

  http429Rate.add(response.status === 429);
  if (response.status === 429) {
    check(response, {
      "rate-limited response has Retry-After": (res) =>
        Number.isFinite(Number(headerValue(res, "retry-after"))) &&
        Number(headerValue(res, "retry-after")) >= 1
    });
    return response;
  }

  const succeeded = response.status >= 200 && response.status < 300;
  unexpectedHttpErrors.add(!succeeded);
  businessCheck(`${name} returns a success status`, succeeded);
  businessCheck(`${name} includes a correlation ID`, Boolean(headerValue(response, "x-correlation-id")));
  return response;
}

function requireSuccess(response) {
  return response.status >= 200 && response.status < 300;
}

function tokenFor(role) {
  const session = vuTokens[role];
  if (session.expiresAt > Date.now() + 30_000) return session.accessToken;

  const usernameEnv = role === "employee"
    ? "FLOWOPS_EMPLOYEE_USERNAME"
    : "FLOWOPS_APPROVER_USERNAME";
  const passwordEnv = role === "employee"
    ? "FLOWOPS_EMPLOYEE_PASSWORD"
    : "FLOWOPS_APPROVER_PASSWORD";
  vuTokens[role] = fetchToken(requiredEnv(usernameEnv), requiredEnv(passwordEnv));
  return vuTokens[role].accessToken;
}

function verifyList(response, label) {
  const body = jsonBody(response);
  businessCheck(
    `${label} has records and pagination`,
    Boolean(
      body &&
      Array.isArray(body.records) &&
      body.pagination &&
      Number.isInteger(body.pagination.page) &&
      Number.isInteger(body.pagination.pageSize) &&
      body.pagination.page >= 1 &&
      body.pagination.pageSize >= 1
    )
  );
  return body;
}

function jsonBody(response) {
  try {
    return response.json();
  } catch (_error) {
    businessCheck("response body is valid JSON", false);
    return null;
  }
}

function businessCheck(name, passed) {
  businessErrors.add(!passed);
  check(null, { [name]: () => passed });
}

function headerValue(response, name) {
  const key = Object.keys(response.headers).find((candidate) =>
    candidate.toLowerCase() === name.toLowerCase()
  );
  return key ? response.headers[key] : undefined;
}

function fetchToken(username, password) {
  const response = http.post(
    tokenUrl,
    {
      grant_type: "password",
      client_id: clientId,
      username,
      password
    },
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      tags: { service: "keycloak", name: "test-user token" }
    }
  );
  if (response.status !== 200) {
    throw new Error(`Keycloak test-user authentication failed with HTTP ${response.status}`);
  }

  const body = response.json();
  if (!body || typeof body.access_token !== "string") {
    throw new Error("Keycloak token response did not contain an access token");
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 300;
  return { accessToken: body.access_token, expiresAt: Date.now() + expiresIn * 1_000 };
}

function assertLocalTargets() {
  const apiHost = hostname(apiBaseUrl);
  const tokenHost = hostname(tokenUrl);
  if (!["localhost", "127.0.0.1", "api"].includes(apiHost)) {
    throw new Error("Performance tests may target only localhost or the local Compose api service");
  }
  if (!["localhost", "127.0.0.1", "keycloak"].includes(tokenHost)) {
    throw new Error("Performance tests may authenticate only against local Keycloak");
  }
}

function hostname(value) {
  const match = /^https?:\/\/([^/:]+)(?::\d+)?(?:\/|$)/.exec(value);
  if (!match) throw new Error("Performance test URLs must be valid HTTP or HTTPS URLs");
  return match[1];
}

function requiredEnv(name) {
  const value = __ENV[name];
  if (!value) throw new Error(`${name} must be provided through the local environment`);
  return value;
}

function positiveInteger(value, defaultValue, name) {
  if (value === undefined || value === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}
