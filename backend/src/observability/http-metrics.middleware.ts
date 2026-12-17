import { NextFunction, Request, Response } from "express";
import {
  apiErrorsTotal,
  apiRequestDurationSeconds,
  apiRequestsTotal
} from "./metrics";

function routeLabel(request: Request): string {
  const route = request.route?.path;
  if (typeof route === "string") {
    return `${request.baseUrl}${route}` || "/";
  }
  return "unmatched";
}

export function recordApiRequest(request: Request, response: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint();
  response.once("finish", () => {
    const labels = {
      method: request.method,
      route: routeLabel(request),
      status_code: String(response.statusCode)
    };
    apiRequestsTotal.labels(labels.method, labels.route, labels.status_code).inc();
    apiRequestDurationSeconds
      .labels(labels.method, labels.route, labels.status_code)
      .observe(Number(process.hrtime.bigint() - startedAt) / 1e9);
    if (response.statusCode >= 400) {
      apiErrorsTotal.labels(labels.method, labels.route, labels.status_code).inc();
    }
  });
  next();
}
