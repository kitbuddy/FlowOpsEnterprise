import { AuthenticatedPrincipal, FlowOpsRole } from "../auth/auth.types";
import { createJwtTokenVerifier } from "../auth/jwt-verifier";

export interface SocketAuthOptions {
  issuer: string;
  audience: string;
  jwksUrl: string;
}

export type SocketPrincipal = AuthenticatedPrincipal & { roles: FlowOpsRole[] };

export function createSocketTokenVerifier(options: SocketAuthOptions): (token: string) => Promise<SocketPrincipal> {
  return createJwtTokenVerifier({
    issuer: options.issuer,
    audience: options.audience,
    jwksUrl: options.jwksUrl
  });
}
