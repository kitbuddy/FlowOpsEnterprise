import { HttpInterceptorFn } from "@angular/common/http";
import { inject } from "@angular/core";
import { OidcSecurityService } from "angular-auth-oidc-client";
import { switchMap } from "rxjs";

const apiPrefix = "http://localhost:3000/api/";

export const keycloakAuthInterceptor: HttpInterceptorFn = (request, next) => {
  if (!request.url.startsWith(apiPrefix)) {
    return next(request);
  }

  return inject(OidcSecurityService).getAccessToken().pipe(
    switchMap((accessToken) => accessToken
      ? next(request.clone({ setHeaders: { Authorization: `Bearer ${accessToken}` } }))
      : next(request))
  );
};
