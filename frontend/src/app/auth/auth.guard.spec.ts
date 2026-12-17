import {
  ActivatedRouteSnapshot,
  Router,
  RouterStateSnapshot,
  UrlTree,
  provideRouter
} from "@angular/router";
import { TestBed } from "@angular/core/testing";
import { OidcSecurityService } from "angular-auth-oidc-client";
import { Observable, firstValueFrom, of } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthSessionService } from "./auth-session.service";
import { authRoleGuard } from "./auth.guard";

describe("Auth role route guard", () => {
  let oidc: { authorize: ReturnType<typeof vi.fn> };
  let session: { initialize: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    oidc = { authorize: vi.fn() };
    session = { initialize: vi.fn(() => of({ authenticated: true, roles: ["EMPLOYEE"] })) };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: OidcSecurityService, useValue: oidc },
        { provide: AuthSessionService, useValue: session }
      ]
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  it("allows a route when the authenticated principal has an allowed role", async () => {
    const result = await runGuard(["EMPLOYEE"]);
    expect(result).toBe(true);
  });

  it("redirects authenticated users without the route role to forbidden", async () => {
    const result = await runGuard(["APPROVER"]);
    expect(result instanceof UrlTree).toBe(true);
    expect(TestBed.inject(Router).serializeUrl(result as UrlTree))
      .toBe("/forbidden");
  });

  it("starts OIDC authorization and denies an unauthenticated route", async () => {
    session.initialize.mockReturnValue(of({ authenticated: false, roles: [] }));
    const result = await runGuard(["EMPLOYEE"]);
    expect(result).toBe(false);
    expect(oidc.authorize).toHaveBeenCalledOnce();
  });

  async function runGuard(roles: string[]): Promise<unknown> {
    const route = { data: { roles } } as unknown as ActivatedRouteSnapshot;
    return firstValueFrom(TestBed.runInInjectionContext(
      () => authRoleGuard(route, {} as RouterStateSnapshot)
    ) as Observable<boolean | UrlTree>);
  }
});
