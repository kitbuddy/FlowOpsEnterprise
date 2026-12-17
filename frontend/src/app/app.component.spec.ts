import { provideHttpClient } from "@angular/common/http";
import { HttpTestingController, provideHttpClientTesting } from "@angular/common/http/testing";
import { ComponentFixture, TestBed } from "@angular/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OidcSecurityService } from "angular-auth-oidc-client";
import { BehaviorSubject, of, Subject } from "rxjs";
import { AuthSessionService } from "./auth/auth-session.service";
import { AppComponent } from "./app.component";
import { RequestRealtimeService, RequestUpdatedEvent } from "./requests/request-realtime.service";
import { RequestRecord } from "./requests/request.models";

const requestRecord: RequestRecord = {
  id: "541c9b23-f1b5-48a8-919a-f705ff82b619",
  title: "Access request",
  description: "Project access",
  status: "PENDING",
  created_by: "08f2e451-73de-4ac6-9b2d-42bc71c3a799",
  created_at: "2026-01-02T03:04:05.000Z",
  updated_at: "2026-01-02T03:04:05.000Z"
};

describe("Request Management dashboard", () => {
  let fixture: ComponentFixture<AppComponent>;
  let http: HttpTestingController;
  let updates: Subject<RequestUpdatedEvent>;
  let reconnected: Subject<void>;
  let connected: BehaviorSubject<boolean>;
  let realtime: RequestRealtimeService;
  let oidc: { getAccessToken: ReturnType<typeof vi.fn>; authorize: ReturnType<typeof vi.fn> };
  let authSession: { initialize: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    updates = new Subject<RequestUpdatedEvent>();
    reconnected = new Subject<void>();
    connected = new BehaviorSubject(false);
    realtime = {
      updates$: updates.asObservable(),
      reconnected$: reconnected.asObservable(),
      connected$: connected.asObservable(),
      connect: vi.fn(),
      disconnect: vi.fn()
    } as unknown as RequestRealtimeService;
    oidc = {
      getAccessToken: vi.fn(() => of("test-token")),
      authorize: vi.fn()
    };
    authSession = {
      initialize: vi.fn(() => of({ authenticated: true, roles: ["ADMIN"] as const }))
    };
    TestBed.configureTestingModule({
      imports: [AppComponent],
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: RequestRealtimeService, useValue: realtime },
        { provide: OidcSecurityService, useValue: oidc },
        { provide: AuthSessionService, useValue: authSession }
      ]
    });
    fixture = TestBed.createComponent(AppComponent);
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
    fixture.destroy();
  });

  function loadDashboard(records: RequestRecord[] = [requestRecord]): void {
    fixture.detectChanges(false);
    http.expectOne((request) =>
      request.url === "http://localhost:3000/api/requests" &&
      request.method === "GET"
    ).flush({
      records,
      pagination: { totalRecords: records.length, totalPages: records.length ? 1 : 0, page: 1, pageSize: 20 }
    });
    fixture.detectChanges(false);
  }

  it("shows loading state, request records, and decisions only for pending rows", () => {
    fixture.detectChanges(false);
    expect(fixture.nativeElement.textContent).toContain("Loading requests");
    http.expectOne((request) => request.method === "GET").flush({
      records: [
        requestRecord,
        { ...requestRecord, id: "approved-id", status: "APPROVED" }
      ],
      pagination: { totalRecords: 2, totalPages: 1, page: 1, pageSize: 20 }
    });

    fixture.detectChanges(false);

    expect(fixture.nativeElement.textContent).toContain("Access request");
    expect(fixture.nativeElement.textContent).toContain("PENDING");
    expect(fixture.nativeElement.querySelectorAll(".approve-button").length).toBe(1);
    expect(fixture.nativeElement.querySelectorAll(".reject-button").length).toBe(1);
  });

  it("shows employees only their own-request workflow controls", () => {
    authSession.initialize.mockReturnValue(of({ authenticated: true, roles: ["EMPLOYEE"] }));
    loadDashboard();

    expect(fixture.componentInstance.isEmployee).toBe(true);
    expect(fixture.nativeElement.textContent).toContain("My requests");
    expect(fixture.nativeElement.querySelector(".create-panel")).not.toBeNull();
    expect(fixture.nativeElement.querySelector(".approve-button")).toBeNull();
    expect(fixture.nativeElement.querySelector(".reject-button")).toBeNull();
  });

  it("shows approvers decisions without request creation controls", () => {
    authSession.initialize.mockReturnValue(of({ authenticated: true, roles: ["APPROVER"] }));
    loadDashboard();

    expect(fixture.nativeElement.querySelector(".create-panel")).toBeNull();
    expect(fixture.nativeElement.querySelector(".approve-button")).not.toBeNull();
    expect(fixture.nativeElement.querySelector(".reject-button")).not.toBeNull();
  });

  it("authenticates the socket and refreshes the current page after a reconnect", () => {
    loadDashboard();
    expect(oidc.authorize).not.toHaveBeenCalled();
    expect(realtime.connect).toHaveBeenCalledOnce();
    connected.next(true);
    reconnected.next();
    http.expectOne((request) => request.method === "GET").flush({
      records: [requestRecord],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    });
    expect(fixture.componentInstance.realtimeConnected).toBe(true);
  });

  it("starts the OIDC authorization flow when no authenticated session exists", () => {
    authSession.initialize.mockReturnValue(of({ authenticated: false, roles: [] }));
    fixture.detectChanges(false);

    expect(oidc.authorize).toHaveBeenCalledOnce();
    expect(realtime.connect).not.toHaveBeenCalled();
    http.expectNone((request) => request.method === "GET");
  });

  it("applies newer real-time status updates once and ignores duplicate events", () => {
    loadDashboard();
    const updatedRequest: RequestRecord = {
      ...requestRecord,
      status: "APPROVED",
      updated_at: "2026-01-03T03:04:05.000Z"
    };
    const update = { eventId: "event-1", request: updatedRequest };
    updates.next(update);
    updates.next(update);
    fixture.detectChanges(false);

    expect(fixture.componentInstance.requests).toEqual([updatedRequest]);
    expect(fixture.nativeElement.querySelector(".approve-button")).toBeNull();
    http.expectNone((request) => request.method === "GET");
  });

  it("synchronizes from the API when a real-time update is not on the current page", () => {
    loadDashboard();
    updates.next({
      eventId: "new-request-event",
      request: { ...requestRecord, id: "another-request" }
    });
    const sync = http.expectOne((request) => request.method === "GET");
    sync.flush({
      records: [{ ...requestRecord, id: "another-request" }],
      pagination: { totalRecords: 2, totalPages: 1, page: 1, pageSize: 20 }
    });
    expect(fixture.componentInstance.requests.map((request) => request.id)).toEqual(["another-request"]);
  });

  it("does not let an in-flight stale list response overwrite a real-time update", () => {
    loadDashboard();
    fixture.componentInstance.loadRequests();
    const staleResponse = http.expectOne((request) => request.method === "GET");

    updates.next({
      eventId: "concurrent-update",
      request: {
        ...requestRecord,
        status: "APPROVED",
        updated_at: "2026-01-03T03:04:05.000Z"
      }
    });
    staleResponse.flush({
      records: [requestRecord],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    });
    const synchronizedResponse = http.expectOne((request) => request.method === "GET");
    synchronizedResponse.flush({
      records: [{
        ...requestRecord,
        status: "APPROVED",
        updated_at: "2026-01-03T03:04:05.000Z"
      }],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    });

    expect(fixture.componentInstance.requests[0]?.status).toBe("APPROVED");
  });

  it("submits a valid request and refreshes the list", () => {
    loadDashboard([]);
    const component = fixture.componentInstance;
    component.form = {
      title: "New request",
      description: ""
    };
    component.createRequest({ valid: true, resetForm: () => undefined });

    const post = http.expectOne((request) =>
      request.method === "POST" && request.url === "http://localhost:3000/api/requests"
    );
    expect(post.request.body).toEqual({
      title: "New request",
      description: undefined
    });
    post.flush({ ...requestRecord, title: "New request" });

    const refresh = http.expectOne((request) =>
      request.method === "GET" && request.url === "http://localhost:3000/api/requests"
    );
    refresh.flush({
      records: [{ ...requestRecord, title: "New request" }],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    });
    fixture.detectChanges(false);

    expect(component.createSuccess).toContain("New request");
    expect(component.creating).toBe(false);
  });

  it("completes create, list, and approval through the dashboard service", () => {
    loadDashboard([]);
    const component = fixture.componentInstance;
    component.form = {
      title: "End-to-end workflow",
      description: "Dashboard workflow check"
    };
    component.createRequest({ valid: true, resetForm: () => undefined });

    http.expectOne((request) => request.method === "POST").flush({
      ...requestRecord,
      title: "End-to-end workflow",
      description: "Dashboard workflow check"
    });
    http.expectOne((request) => request.method === "GET").flush({
      records: [{
        ...requestRecord,
        title: "End-to-end workflow",
        description: "Dashboard workflow check"
      }],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    });

    const pending = component.requests[0];
    expect(pending?.status).toBe("PENDING");
    component.decide(pending!, "APPROVED");
    http.expectOne((request) => request.method === "PATCH").flush({
      ...pending!,
      status: "APPROVED",
      updated_at: "2026-01-03T03:04:05.000Z"
    });
    fixture.detectChanges(false);

    expect(component.requests[0]?.status).toBe("APPROVED");
    expect(fixture.nativeElement.querySelector(".approve-button")).toBeNull();
    expect(component.createSuccess).toContain("End-to-end workflow");
  });

  it("does not submit an invalid form", () => {
    loadDashboard([]);
    fixture.componentInstance.createRequest({ valid: false, resetForm: () => undefined });

    http.expectNone((request) => request.method === "POST");
    expect(fixture.componentInstance.creating).toBe(false);
  });

  it("does not submit whitespace-only titles", () => {
    loadDashboard([]);
    fixture.componentInstance.form = {
      title: "   ",
      description: ""
    };
    fixture.componentInstance.createRequest({ valid: true, resetForm: () => undefined });

    http.expectNone((request) => request.method === "POST");
    expect(fixture.componentInstance.createError).toContain("title");
  });

  it("does not include a client-controlled creator identity in a new request", () => {
    loadDashboard([]);
    fixture.componentInstance.form = {
      title: "Valid title",
      description: ""
    };
    fixture.componentInstance.createRequest({ valid: true, resetForm: () => undefined });
    const request = http.expectOne((candidate) => candidate.method === "POST");
    expect(request.request.body).toEqual({ title: "Valid title", description: undefined });
    request.flush(requestRecord);
    http.expectOne((candidate) => candidate.method === "GET").flush({
      records: [requestRecord],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    });
  });

  it("shows API validation errors from request creation", () => {
    loadDashboard([]);
    fixture.componentInstance.form = {
      title: "Valid title",
      description: ""
    };
    fixture.componentInstance.createRequest({ valid: true, resetForm: () => undefined });
    http.expectOne((request) => request.method === "POST").flush(
      { error: "Request could not be created" },
      { status: 400, statusText: "Bad Request" }
    );
    fixture.detectChanges(false);

    expect(fixture.componentInstance.createError).toBe("Request could not be created");
    expect(fixture.componentInstance.creating).toBe(false);
  });

  it("shows a clear conflict message and refreshes after a 409", () => {
    loadDashboard();
    fixture.componentInstance.decide(requestRecord, "APPROVED");
    const patch = http.expectOne((request) => request.method === "PATCH");
    expect(patch.request.body).toEqual({ status: "APPROVED" });
    patch.flush(
      { error: "Request status can only be changed while it is PENDING" },
      { status: 409, statusText: "Conflict" }
    );

    const refresh = http.expectOne((request) => request.method === "GET");
    refresh.flush({
      records: [{ ...requestRecord, status: "REJECTED" }],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    });
    fixture.detectChanges(false);

    expect(fixture.componentInstance.actionErrors[requestRecord.id]).toContain("already reviewed");
    expect(fixture.nativeElement.querySelector(".approve-button")).toBeNull();
    expect(fixture.nativeElement.textContent).toContain("already reviewed elsewhere");
  });

  it("reports API errors when the request list cannot be loaded", () => {
    fixture.detectChanges(false);
    http.expectOne((request) => request.method === "GET").flush(
      { error: "Service unavailable" },
      { status: 500, statusText: "Server Error" }
    );
    fixture.detectChanges(false);

    expect(fixture.nativeElement.textContent).toContain("Service unavailable");
    expect(fixture.nativeElement.textContent).toContain("Try again");
  });
});
