import Ajv2020, { AnySchema, ErrorObject, ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { openApiDocumentId, openApiSpec } from "./openapi";

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema({ $id: openApiDocumentId, ...openApiSpec } as AnySchema);
const validators = new Map<string, ValidateFunction>();

export function validateOpenApiSchema(
  schemaName: string,
  value: unknown
): string[] {
  let validate = validators.get(schemaName);
  if (!validate) {
    validate = ajv.compile({
      $ref: `${openApiDocumentId}#/components/schemas/${schemaName}`
    });
    validators.set(schemaName, validate);
  }
  if (validate(value)) {
    return [];
  }
  return (validate.errors ?? []).map(formatValidationError);
}

export function assertResponseSchema(schemaName: string, value: unknown): unknown {
  const serializedValue: unknown = JSON.parse(JSON.stringify(value)) as unknown;
  const errors = validateOpenApiSchema(schemaName, serializedValue);
  if (errors.length > 0) {
    throw new Error(`Response failed ${schemaName} schema validation: ${errors.join("; ")}`);
  }
  return serializedValue;
}

function formatValidationError(error: ErrorObject): string {
  const path = error.instancePath || "/";
  return `${path} ${error.message ?? "is invalid"}`;
}
