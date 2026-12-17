import { provideHttpClient, withInterceptors } from "@angular/common/http";
import { HttpTestingController, provideHttpClientTesting } from "@angular/common/http/testing";
import { TestBed } from "@angular/core/testing";
import { OidcSecurityService } from "angular-auth-oidc-client";
import { HttpClient } from "@angular/common/http";
import { of } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keycloakAuthInterceptor } from "./auth.interceptor";

describe("Keycloak HTTP interceptor", () => {
  let http: HttpTestingController;
  let client: HttpClient;
  let getAccessToken: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    getAccessToken = vi.fn(() => of("test-access-token"));
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(withInterceptors([keycloakAuthInterceptor])),
        provideHttpClientTesting(),
        {
          provide: OidcSecurityService,
          useValue: { getAccessToken }
        }
      ]
    });
    http = TestBed.inject(HttpTestingController);
    client = TestBed.inject(HttpClient);
  });

  afterEach(() => http.verify());

  it("attaches the current access token to request API calls", () => {
    client.get("http://localhost:3000/api/requests").subscribe();
    const request = http.expectOne("http://localhost:3000/api/requests");
    expect(request.request.headers.get("Authorization")).toBe("Bearer test-access-token");
    request.flush({ records: [], pagination: { totalRecords: 0, totalPages: 0, page: 1, pageSize: 20 } });
  });

  it("does not attach API credentials to unrelated requests", () => {
    client.get("http://localhost:3000/health/live").subscribe();
    const request = http.expectOne("http://localhost:3000/health/live");
    expect(request.request.headers.has("Authorization")).toBe(false);
    expect(getAccessToken).not.toHaveBeenCalled();
    request.flush({ status: "ok" });
  });
});
