import { CanActivateFn, Router } from "@angular/router";
import { inject } from "@angular/core";
import { OidcSecurityService } from "angular-auth-oidc-client";
import { map } from "rxjs";
import { AuthSessionService, flowOpsRoles } from "./auth-session.service";

export const authRoleGuard: CanActivateFn = (route) => {
  const oidc = inject(OidcSecurityService);
  const router = inject(Router);
  const authSession = inject(AuthSessionService);
  const allowedRoles = Array.isArray(route.data["roles"])
    ? route.data["roles"] as string[]
    : [...flowOpsRoles];

  return authSession.initialize().pipe(map((session) => {
    if (!session.authenticated) {
      void oidc.authorize();
      return false;
    }
    return allowedRoles.some((role) => session.roles.includes(role as typeof flowOpsRoles[number]))
      ? true
      : router.createUrlTree(["/forbidden"]);
  }));
};
