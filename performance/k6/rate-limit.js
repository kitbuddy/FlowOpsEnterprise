import http from "k6/http";
import { check } from "k6";
import { Counter, Rate } from "k6/metrics";

const unexpectedErrors = new Rate("unexpected_http_errors");
const rateLimitedResponses = new Counter("rate_limit_responses");
const apiBaseUrl = (__ENV.API_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
const tokenUrl = __ENV.KEYCLOAK_TOKEN_URL ||
  "http://localhost:8080/realms/flowops/protocol/openid-connect/token";
const requestCount = positiveInteger(__ENV.RATE_LIMIT_TEST_REQUESTS, 110);
const configuredCapacity = positiveInteger(__ENV.API_RATE_LIMIT_PER_MINUTE, 100);

export const options = {
  scenarios: {
    controlled_rate_limit_probe: {
      executor: "shared-iterations",
      vus: 1,
      iterations: requestCount,
      maxDuration: "2m"
    }
  },
  thresholds: {
    unexpected_http_errors: ["rate<0.01"],
    rate_limit_responses: ["count>0"],
    checks: ["rate==1"]
  }
};

export function setup() {
  const apiHost = hostname(apiBaseUrl);
  const tokenHost = hostname(tokenUrl);
  if (!["localhost", "127.0.0.1", "api"].includes(apiHost) ||
      !["localhost", "127.0.0.1", "keycloak"].includes(tokenHost)) {
    throw new Error("Rate-limit test is restricted to the local Compose API and Keycloak");
  }
  if (requestCount <= configuredCapacity || requestCount > configuredCapacity * 2) {
    throw new Error("RATE_LIMIT_TEST_REQUESTS must be above the configured limit and no more than twice that limit");
  }

  const response = http.post(
    tokenUrl,
    {
      grant_type: "password",
      client_id: __ENV.KEYCLOAK_CLIENT_ID || "flowops-angular",
      username: requiredEnv("FLOWOPS_EMPLOYEE_USERNAME"),
      password: requiredEnv("FLOWOPS_EMPLOYEE_PASSWORD")
    },
    {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      tags: { service: "keycloak", name: "rate-limit test token" }
    }
  );
  if (response.status !== 200 || typeof response.json("access_token") !== "string") {
    throw new Error(`Keycloak test-user authentication failed with HTTP ${response.status}`);
  }
  return { accessToken: response.json("access_token") };
}

export default function (data) {
  const response = http.get(
    `${apiBaseUrl}/api/requests?page=1&pageSize=1`,
    {
      headers: { Authorization: `Bearer ${data.accessToken}` },
      tags: { service: "flowops-api", name: "rate-limit probe" }
    }
  );

  if (response.status === 429) {
    rateLimitedResponses.add(1);
    check(response, {
      "429 response includes a positive Retry-After": (res) =>
        Number.isFinite(Number(headerValue(res, "retry-after"))) &&
        Number(headerValue(res, "retry-after")) >= 1
    });
    return;
  }

  const succeeded = response.status === 200;
  unexpectedErrors.add(!succeeded);
  check(response, {
    "request is either admitted or rate limited": (res) => res.status === 200,
    "admitted response includes correlation ID": (res) =>
      res.status !== 200 || Boolean(headerValue(res, "x-correlation-id"))
  });
}

function requiredEnv(name) {
  const value = __ENV[name];
  if (!value) throw new Error(`${name} must be provided through the local environment`);
  return value;
}

function positiveInteger(value, defaultValue) {
  if (value === undefined || value === "") return defaultValue;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error("Rate-limit configuration values must be positive integers");
  }
  return parsed;
}

function hostname(value) {
  const match = /^https?:\/\/([^/:]+)(?::\d+)?(?:\/|$)/.exec(value);
  if (!match) throw new Error("Performance test URLs must be valid HTTP or HTTPS URLs");
  return match[1];
}

function headerValue(response, name) {
  const key = Object.keys(response.headers).find((candidate) =>
    candidate.toLowerCase() === name.toLowerCase()
  );
  return key ? response.headers[key] : undefined;
}
