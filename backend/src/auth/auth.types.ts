import { JWTPayload } from "jose";

export const flowOpsRoles = ["EMPLOYEE", "APPROVER", "ADMIN"] as const;
export type FlowOpsRole = typeof flowOpsRoles[number];

export interface AuthenticatedPrincipal {
  subject: string;
  roles: FlowOpsRole[];
  claims: JWTPayload;
  expiresAt: number;
}

declare global {
  namespace Express {
    interface Request {
      principal?: AuthenticatedPrincipal;
    }
  }
}

export function rolesFromClaims(claims: JWTPayload): FlowOpsRole[] {
  const realmRoles = claims["realm_access"];
  const resourceAccess = claims["resource_access"];
  const apiRoles = typeof resourceAccess === "object" && resourceAccess !== null
    ? (resourceAccess as Record<string, unknown>)["flowops-api"]
    : undefined;
  const candidates = [
    ...(typeof realmRoles === "object" && realmRoles !== null &&
      Array.isArray((realmRoles as Record<string, unknown>)["roles"])
      ? (realmRoles as { roles: unknown[] }).roles
      : []),
    ...(typeof apiRoles === "object" && apiRoles !== null &&
      Array.isArray((apiRoles as Record<string, unknown>)["roles"])
      ? (apiRoles as { roles: unknown[] }).roles
      : [])
  ];
  return flowOpsRoles.filter((role) => candidates.includes(role));
}
