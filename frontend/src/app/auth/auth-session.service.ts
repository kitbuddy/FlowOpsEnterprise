import { Injectable, inject } from "@angular/core";
import { OidcSecurityService } from "angular-auth-oidc-client";
import { Observable, map, of, shareReplay, switchMap } from "rxjs";

export const flowOpsRoles = ["EMPLOYEE", "APPROVER", "ADMIN"] as const;
export type FlowOpsRole = typeof flowOpsRoles[number];

export interface AuthSession {
  authenticated: boolean;
  roles: FlowOpsRole[];
}

@Injectable({ providedIn: "root" })
export class AuthSessionService {
  private readonly oidc = inject(OidcSecurityService);
  private session$: Observable<AuthSession> | undefined;

  initialize(): Observable<AuthSession> {
    if (!this.session$) {
      this.session$ = this.oidc.checkAuth().pipe(
        switchMap((auth) => {
          if (!auth.isAuthenticated || !auth.accessToken) {
            return of({ authenticated: false, roles: [] });
          }
          return this.oidc.getPayloadFromAccessToken().pipe(
            map((payload) => ({
              authenticated: true,
              roles: rolesInPayload(payload)
            }))
          );
        }),
        shareReplay({ bufferSize: 1, refCount: false })
      );
    }
    return this.session$;
  }
}

function rolesInPayload(payload: unknown): FlowOpsRole[] {
  if (typeof payload !== "object" || payload === null) return [];
  const realmAccess = (payload as Record<string, unknown>)["realm_access"];
  if (typeof realmAccess !== "object" || realmAccess === null) return [];
  const roles = (realmAccess as Record<string, unknown>)["roles"];
  if (!Array.isArray(roles)) return [];
  return flowOpsRoles.filter((role) => roles.includes(role));
}
