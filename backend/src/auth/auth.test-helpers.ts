import { RequestHandler } from "express";
import { AuthenticatedPrincipal, FlowOpsRole } from "./auth.types";

export function testPrincipalMiddleware(
  roles: FlowOpsRole[] = ["ADMIN"],
  subject = "08f2e451-73de-4ac6-9b2d-42bc71c3a799"
): RequestHandler {
  const principal: AuthenticatedPrincipal = {
    subject,
    roles,
    claims: { sub: subject, exp: Math.floor(Date.now() / 1_000) + 60 },
    expiresAt: Math.floor(Date.now() / 1_000) + 60
  };
  return (request, _response, next) => {
    request.principal = principal;
    next();
  };
}
