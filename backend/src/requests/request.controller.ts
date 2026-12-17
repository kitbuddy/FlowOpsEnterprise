import { NextFunction, Request, RequestHandler, Response } from "express";
import {
  CreateRequestInput,
  ListRequestsQuery,
  RequestDecision,
  RequestStatus,
  SortOrder
} from "./request.types";
import { RequestService } from "./request.service";
import { assertResponseSchema, validateOpenApiSchema } from "../openapi/schema-validation";
import { AuthenticationRequiredError } from "../auth/auth.middleware";

export class RequestValidationError extends Error {
  readonly statusCode = 400;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateCreateRequest(body: unknown, subject: string): CreateRequestInput {
  if (!isRecord(body)) {
    throw new RequestValidationError("Request body must be a JSON object");
  }

  if (typeof body["title"] !== "string" || body["title"].trim().length === 0) {
    throw new RequestValidationError("title must be a non-empty string");
  }

  const description = body["description"];
  if (description !== undefined && description !== null && typeof description !== "string") {
    throw new RequestValidationError("description must be a string or null");
  }

  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(subject)) {
    throw new RequestValidationError("Authenticated subject must be a UUID");
  }
  assertRequestSchema("CreateRequestInput", body);

  return {
    title: body["title"].trim(),
    description: typeof description === "string" ? description : null,
    created_by: subject
  };
}

function parsePositiveInteger(value: unknown, name: string, defaultValue: number): number {
  if (value === undefined) {
    return defaultValue;
  }
  if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) {
    throw new RequestValidationError(`${name} must be a positive integer`);
  }

  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new RequestValidationError(`${name} must be a safe positive integer`);
  }
  return parsed;
}

function validateListRequestsQuery(query: unknown): ListRequestsQuery {
  if (!isRecord(query)) {
    throw new RequestValidationError("Query parameters are invalid");
  }

  const page = parsePositiveInteger(query["page"], "page", 1);
  const pageSize = parsePositiveInteger(query["pageSize"], "pageSize", 20);
  if (pageSize > 100) {
    throw new RequestValidationError("pageSize must not exceed 100");
  }
  if (!Number.isSafeInteger((page - 1) * pageSize)) {
    throw new RequestValidationError("page and pageSize exceed the supported range");
  }

  const statusValue = query["status"];
  if (
    statusValue !== undefined &&
    statusValue !== "PENDING" &&
    statusValue !== "APPROVED" &&
    statusValue !== "REJECTED"
  ) {
    throw new RequestValidationError("status must be PENDING, APPROVED, or REJECTED");
  }

  const searchValue = query["search"];
  if (searchValue !== undefined && typeof searchValue !== "string") {
    throw new RequestValidationError("search must be a string");
  }
  const search = typeof searchValue === "string" ? searchValue.trim() : undefined;
  if (search && search.length > 200) {
    throw new RequestValidationError("search must not exceed 200 characters");
  }

  const sortOrderValue = query["sortOrder"];
  if (sortOrderValue !== undefined && sortOrderValue !== "asc" && sortOrderValue !== "desc") {
    throw new RequestValidationError("sortOrder must be asc or desc");
  }
  const validatedQuery: ListRequestsQuery = {
    page,
    pageSize,
    status: statusValue as RequestStatus | undefined,
    search: search || undefined,
    sortOrder: (sortOrderValue as SortOrder | undefined) ?? "desc"
  };
  assertRequestSchema("ListRequestsQuery", validatedQuery);
  return validatedQuery;
}

function validateRequestId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
  ) {
    throw new RequestValidationError("id must be a valid UUID");
  }
  return value;
}

function validateDecision(body: unknown): RequestDecision {
  if (!isRecord(body) || (body["status"] !== "APPROVED" && body["status"] !== "REJECTED")) {
    throw new RequestValidationError("status must be APPROVED or REJECTED");
  }
  assertRequestSchema("RequestDecisionInput", body);
  return body["status"];
}

function assertRequestSchema(schemaName: string, value: unknown): void {
  const errors = validateOpenApiSchema(schemaName, value);
  if (errors.length > 0) {
    throw new RequestValidationError(`Request failed ${schemaName} schema validation: ${errors.join("; ")}`);
  }
}

export function createRequestController(service: RequestService): RequestHandler {
  return (request: Request, response: Response, next: NextFunction) => {
    let input: CreateRequestInput;
    try {
      if (!request.principal) {
        throw new AuthenticationRequiredError();
      }
      input = validateCreateRequest(request.body, request.principal.subject);
    } catch (error) {
      next(error);
      return;
    }

    void service
      .create(input)
      .then((createdRequest) => response
        .status(201)
        .json(assertResponseSchema("RequestRecord", createdRequest)))
      .catch(next);
  };
}

export function listRequestsController(service: RequestService): RequestHandler {
  return (request: Request, response: Response, next: NextFunction) => {
    let query: ListRequestsQuery;
    try {
      query = validateListRequestsQuery(request.query);
      const principal = request.principal;
      if (!principal) {
        throw new AuthenticationRequiredError();
      }
      if (principal.roles.includes("EMPLOYEE") && !principal.roles.includes("APPROVER") &&
        !principal.roles.includes("ADMIN")) {
        query.ownerId = principal.subject;
      }
    } catch (error) {
      next(error);
      return;
    }

    void service
      .list(query)
      .then((result) => response.json(assertResponseSchema("PaginatedRequests", result)))
      .catch(next);
  };
}

export function transitionRequestStatusController(service: RequestService): RequestHandler {
  return (request: Request, response: Response, next: NextFunction) => {
    let id: string;
    let status: RequestDecision;
    try {
      id = validateRequestId(request.params["id"]);
      status = validateDecision(request.body);
    } catch (error) {
      next(error);
      return;
    }

    void service
      .transitionStatus(id, status)
      .then((result) => {
        if (result.outcome === "not_found") {
          response.status(404).json(assertResponseSchema("Error", { error: "Request not found" }));
          return;
        }
        if (result.outcome === "conflict") {
          response.status(409).json(assertResponseSchema("ConflictError", {
            error: "Request status can only be changed while it is PENDING",
            currentStatus: result.currentStatus
          }));
          return;
        }
        response.json(assertResponseSchema("RequestRecord", result.request));
      })
      .catch(next);
  };
}
