import { ApplicationConfig } from "@angular/core";
import { provideHttpClient, withInterceptors } from "@angular/common/http";
import { provideAuth } from "angular-auth-oidc-client";
import { provideRouter } from "@angular/router";
import { appRoutes } from "./app.routes";
import { keycloakAuthInterceptor } from "./auth/auth.interceptor";

export const appConfig: ApplicationConfig = {
  providers: [
    provideHttpClient(withInterceptors([keycloakAuthInterceptor])),
    provideRouter(appRoutes),
    provideAuth({
      config: {
        authority: "http://localhost:8080/realms/flowops",
        clientId: "flowops-angular",
        redirectUrl: window.location.origin,
        postLogoutRedirectUri: window.location.origin,
        responseType: "code",
        scope: "openid profile email",
        silentRenew: true,
        useRefreshToken: true,
        renewTimeBeforeTokenExpiresInSeconds: 30
      }
    })
  ]
};
