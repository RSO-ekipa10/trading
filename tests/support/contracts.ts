import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

type Doc = Record<string, any>;

const read = (file: string): Doc => parse(readFileSync(new URL(`../../contracts/${file}`, import.meta.url), "utf8")) as Doc;

/** The contracts of this service. */
export const openapi = read("openapi.yaml");
export const internalOpenapi = read("internal.openapi.yaml");
export const asyncapi = read("asyncapi.yaml");

// OpenAPI 3.1 schemas are JSON Schema 2020-12; the formats (uuid, date-time) are checked too.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats.default(ajv);

// AsyncAPI 3.0 schemas default to a superset of JSON Schema draft-07.
const asyncapiAjv = new Ajv({ strict: false, allErrors: true });
addFormats.default(asyncapiAjv);

const describeErrors = (errors: ReadonlyArray<{ instancePath: string; message?: string }> | null | undefined): string[] =>
  (errors ?? []).map((error) => `${error.instancePath} ${error.message ?? ""}`);

function resolveResponse(doc: Doc, response: Doc): Doc {
  return response.$ref ? doc["components"].responses[String(response.$ref).split("/").pop() ?? ""] : response;
}

/** Errors of a body against the schema of an operation's response in an OpenAPI document; empty = valid. */
export function responseErrorsIn(doc: Doc, path: string, method: string, status: number, body: unknown): string[] {
  const response = doc["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (!response) return [`${method} ${path} has no ${status} response in the contract`];
  const resolved = resolveResponse(doc, response);
  const content = resolved.content?.["application/json"] ?? resolved.content?.["application/problem+json"];
  if (!content) return [];
  const validate = ajv.compile({ components: doc["components"], ...content.schema });
  return validate(body) ? [] : describeErrors(validate.errors);
}

/** Errors of a body against a response in contracts/openapi.yaml (the public API). */
export const publicResponseErrors = (path: string, method: string, status: number, body: unknown): string[] => responseErrorsIn(openapi, path, method, status, body);

/** Errors of a body against a response in contracts/internal.openapi.yaml. */
export const internalResponseErrors = (path: string, method: string, status: number, body: unknown): string[] =>
  responseErrorsIn(internalOpenapi, path, method, status, body);

/** Errors of an event against a schema of contracts/asyncapi.yaml, for example "TradeExecutedEvent". */
export function eventErrors(schemaName: string, event: unknown): string[] {
  const validate = asyncapiAjv.compile({ components: asyncapi["components"], $ref: `#/components/schemas/${schemaName}` });
  return validate(event) ? [] : describeErrors(validate.errors);
}
