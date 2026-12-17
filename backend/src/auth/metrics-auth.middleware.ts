import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { NextFunction, Request, RequestHandler, Response } from "express";
import { requireRoles } from "./auth.middleware";

export function createMetricsAuthentication(
  authenticateJwt: RequestHandler,
  tokenFile: string | undefined = process.env.METRICS_SCRAPE_TOKEN_FILE
): RequestHandler {
  const requireAdmin = requireRoles("ADMIN");
  return (request: Request, response: Response, next: NextFunction): void => {
    const bearer = request.header("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
    void (bearer && tokenFile ? matchesSecretFile(bearer, tokenFile) : Promise.resolve(false))
      .then((isServiceToken) => {
        if (isServiceToken) {
          next();
          return;
        }
        authenticateJwt(request, response, () => {
          requireAdmin(request, response, next);
        });
      })
      .catch(next);
  };
}

async function matchesSecretFile(candidate: string, filePath: string): Promise<boolean> {
  try {
    const configured = (await readFile(filePath, "utf8")).trim();
    const candidateBuffer = Buffer.from(candidate);
    const configuredBuffer = Buffer.from(configured);
    return configuredBuffer.length > 0 &&
      candidateBuffer.length === configuredBuffer.length &&
      timingSafeEqual(candidateBuffer, configuredBuffer);
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
