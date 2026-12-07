import { readFileSync } from "node:fs";
import { Ajv, type ErrorObject } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

type Doc = Record<string, any>;
type Validator = (data: unknown) => boolean;

const loadContract = (name: string): Doc => {
  const url = new URL(`../../contracts/${name}`, import.meta.url);
  return parse(readFileSync(url, "utf8")) as Doc;
};

export const openapi = loadContract("openapi.yaml");
export const internalOpenapi = loadContract("internal.openapi.yaml");
export const asyncapi = loadContract("asyncapi.yaml");

// OpenAPI 3.1 uses JSON Schema 2020-12; AsyncAPI 3.0 schemas default to a draft-07 superset. Formats such as uuid
// and date-time are enforced in both.
const openapiAjv = new Ajv2020({ strict: false, allErrors: true });
const asyncapiAjv = new Ajv({ strict: false, allErrors: true });
addFormats.default(openapiAjv);
addFormats.default(asyncapiAjv);

const messages = (errors: ErrorObject[] | null | undefined): string[] =>
  (errors ?? []).map(({ instancePath, message }) => `${instancePath} ${message ?? ""}`);

/** Runs a compiled validator and returns its messages, an empty list when the data is valid. */
const check = (validate: Validator & { errors?: ErrorObject[] | null }, data: unknown): string[] =>
  validate(data) ? [] : messages(validate.errors);

const componentName = (ref: string): string => ref.slice(ref.lastIndexOf("/") + 1);

const dereference = (doc: Doc, response: Doc): Doc =>
  typeof response.$ref === "string" ? doc["components"].responses[componentName(response.$ref)] : response;

const JSON_MEDIA_TYPES = ["application/json", "application/problem+json"];

/** Errors of a body against the schema of one response of an OpenAPI operation; empty means valid. */
export function responseErrorsIn(doc: Doc, path: string, method: string, status: number, body: unknown): string[] {
  const declared = doc["paths"][path]?.[method.toLowerCase()]?.responses?.[String(status)];
  if (declared === undefined) return [`${method} ${path} has no ${status} response in the contract`];

  const { content } = dereference(doc, declared);
  const media = JSON_MEDIA_TYPES.map((type) => content?.[type]).find((entry) => entry !== undefined);
  if (media === undefined) return [];

  return check(openapiAjv.compile({ components: doc["components"], ...media.schema }), body);
}

/** Errors of a body against a response in contracts/openapi.yaml (the public API). */
export const publicResponseErrors = (path: string, method: string, status: number, body: unknown): string[] =>
  responseErrorsIn(openapi, path, method, status, body);

/** Errors of a body against a response in contracts/internal.openapi.yaml. */
export const internalResponseErrors = (path: string, method: string, status: number, body: unknown): string[] =>
  responseErrorsIn(internalOpenapi, path, method, status, body);

/** Errors of an event against a named schema of contracts/asyncapi.yaml, e.g. "TradeExecutedEvent". */
export function eventErrors(schemaName: string, event: unknown): string[] {
  const schema = { components: asyncapi["components"], $ref: `#/components/schemas/${schemaName}` };
  return check(asyncapiAjv.compile(schema), event);
}
