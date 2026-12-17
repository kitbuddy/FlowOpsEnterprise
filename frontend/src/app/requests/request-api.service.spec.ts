import { provideHttpClient } from "@angular/common/http";
import { HttpTestingController, provideHttpClientTesting } from "@angular/common/http/testing";
import { TestBed } from "@angular/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RequestApiService } from "./request-api.service";
import { RequestRecord } from "./request.models";

describe("RequestApiService", () => {
  let service: RequestApiService;
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideHttpClient(), provideHttpClientTesting()]
    });
    service = TestBed.inject(RequestApiService);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => http.verify());

  it("sends server-side filters and pagination to GET /api/requests", () => {
    service.list({
      page: 2,
      pageSize: 10,
      status: "PENDING",
      search: "budget"
    }).subscribe();

    const request = http.expectOne(
      (candidate) => candidate.url === "http://localhost:3000/api/requests"
    );
    expect(request.request.method).toBe("GET");
    expect(request.request.params.get("page")).toBe("2");
    expect(request.request.params.get("pageSize")).toBe("10");
    expect(request.request.params.get("status")).toBe("PENDING");
    expect(request.request.params.get("search")).toBe("budget");
    expect(request.request.params.get("sortOrder")).toBe("desc");
    request.flush({ records: [], pagination: { totalRecords: 0, totalPages: 0, page: 2, pageSize: 10 } });
  });

  it("posts new requests", () => {
    const input = {
      title: "Access",
      description: "Need access"
    };
    service.create(input).subscribe();

    const request = http.expectOne("http://localhost:3000/api/requests");
    expect(request.request.method).toBe("POST");
    expect(request.request.body).toEqual(input);
    request.flush({
      id: "request-id",
      ...input,
      description: input.description,
      status: "PENDING",
      created_by: "08f2e451-73de-4ac6-9b2d-42bc71c3a799",
      created_at: "2026-01-02T03:04:05.000Z",
      updated_at: "2026-01-02T03:04:05.000Z"
    } satisfies RequestRecord);
  });

  it("patches only the requested status decision", () => {
    service.updateStatus("request/id", "REJECTED").subscribe();

    const request = http.expectOne("http://localhost:3000/api/requests/request%2Fid/status");
    expect(request.request.method).toBe("PATCH");
    expect(request.request.body).toEqual({ status: "REJECTED" });
    request.flush({ id: "request/id", status: "REJECTED" });
  });
});
