import { NextFunction, Request, RequestHandler, Response } from "express";
import { AuthenticatedPrincipal, FlowOpsRole } from "./auth.types";
import { JwtVerificationOptions, TokenVerifier, createJwtTokenVerifier } from "./jwt-verifier";

export class AuthenticationRequiredError extends Error {
  constructor() {
    super("Authentication is required");
    this.name = "AuthenticationRequiredError";
  }
}

export class AuthorizationDeniedError extends Error {
  constructor() {
    super("Insufficient permissions");
    this.name = "AuthorizationDeniedError";
  }
}

export function createAuthenticationMiddleware(
  options: JwtVerificationOptions,
  verifyToken: TokenVerifier = createJwtTokenVerifier(options)
): RequestHandler {
  return (request: Request, response: Response, next: NextFunction): void => {
    const authorization = request.header("authorization");
    const match = authorization?.match(/^Bearer ([^\s]+)$/i);
    if (!match?.[1]) {
      unauthorized(response);
      return;
    }

    void verifyToken(match[1]).then((principal) => {
      request.principal = principal;
      next();
    }).catch(() => unauthorized(response));
  };
}

export function requireRoles(...allowedRoles: FlowOpsRole[]): RequestHandler {
  return (request, response, next) => {
    const principal: AuthenticatedPrincipal | undefined = request.principal;
    if (!principal) {
      unauthorized(response);
      return;
    }
    if (!allowedRoles.some((role) => principal.roles.includes(role))) {
      response.status(403).json({ error: "Insufficient permissions" });
      return;
    }
    next();
  };
}

function unauthorized(response: Response): void {
  response.setHeader("WWW-Authenticate", 'Bearer realm="flowops-api"');
  response.status(401).json({ error: "Unauthorized" });
}
