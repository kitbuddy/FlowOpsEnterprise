import { createRemoteJWKSet, jwtVerify } from "jose";
import { AuthenticatedPrincipal, rolesFromClaims } from "./auth.types";

export interface JwtVerificationOptions {
  issuer: string;
  audience: string;
  jwksUrl: string;
}

export type TokenVerifier = (token: string) => Promise<AuthenticatedPrincipal>;

export function createJwtTokenVerifier(options: JwtVerificationOptions): TokenVerifier {
  const issuer = requiredUrl(options.issuer, "AUTH_ISSUER").toString();
  const jwks = createRemoteJWKSet(requiredUrl(options.jwksUrl, "AUTH_JWKS_URL"));
  const audience = options.audience.trim();
  if (!audience) {
    throw new Error("AUTH_AUDIENCE must not be empty");
  }

  return async (token) => {
    const { payload } = await jwtVerify(token, jwks, {
      issuer,
      audience,
      algorithms: ["RS256"]
    });
    if (typeof payload.sub !== "string" || !payload.sub) {
      throw new Error("Access token has no subject");
    }
    if (typeof payload.exp !== "number" || payload.exp <= Math.floor(Date.now() / 1_000)) {
      throw new Error("Access token has no valid expiration");
    }

    return {
      subject: payload.sub,
      roles: rolesFromClaims(payload),
      claims: payload,
      expiresAt: payload.exp
    };
  };
}

function requiredUrl(value: string, name: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "keycloak") {
    throw new Error(`${name} must use HTTPS outside local development`);
  }
  return url;
}
