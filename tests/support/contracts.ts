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

// The contracts of the other services sit in contracts/external as copies (their origin and checksums are in
// contracts/README.md). This repository is built alone and its pipeline has no sibling checkouts, so a comparison
// against a sibling folder would be skipped there and never run.
/** What markets expects of the funding call (markets' contracts/outgoing). */
export const marketsFundingContract = loadContract("external/markets-trading-market-funding.openapi.yaml");
/** What payments proposes for the debit call. */
export const paymentsDebitContract = loadContract("external/payments-trading-debit.openapi.yaml");
/** The events of payments, among them the WithdrawalRefunded it consumes from trading. */
export const paymentsAsyncapi = loadContract("external/payments-asyncapi.yaml");
/** The events of tenants, three of which trading consumes. */
export const tenantsAsyncapi = loadContract("external/tenants-asyncapi.yaml");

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

/** A JSON body of an OpenAPI document: its schema and the examples beside it. */
export interface DescribedBody {
  where: string;
  /** Null for a request body. */
  status: number | null;
  schema: Doc;
  examples: unknown[];
}

/** Every JSON body of every operation, shared responses filled in. */
export function describedBodies(doc: Doc): DescribedBody[] {
  const bodies = (where: string, status: number | null, holder: Doc | undefined): DescribedBody[] =>
    Object.entries((holder?.["content"] ?? {}) as Record<string, Doc>)
      .filter(([type]) => JSON_MEDIA_TYPES.includes(type))
      .map(([, { schema, example, examples }]) => {
        const named = Object.values((examples ?? {}) as Record<string, { value: unknown }>).map(({ value }) => value);
        return { where, status, schema, examples: example === undefined ? named : [example, ...named] };
      });
  const operations = Object.values(doc["paths"] as Record<string, Record<string, Doc>>).flatMap((item) => Object.values(item));
  return operations.flatMap(({ operationId, requestBody, responses }) => [
    ...bodies(`${operationId} request`, null, requestBody),
    ...Object.entries(responses as Record<string, Doc>).flatMap(([status, declared]) => bodies(`${operationId} ${status}`, Number(status), dereference(doc, declared))),
  ]);
}

/** Errors of a value against a schema found in an OpenAPI document; empty means valid. */
export const describedBodyErrors = (doc: Doc, schema: Doc, value: unknown): string[] => check(openapiAjv.compile({ components: doc["components"], ...schema }), value);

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

/** Errors of an event against a named schema of any AsyncAPI document, e.g. "WithdrawalRefundedEvent" of payments. */
export function eventErrorsIn(doc: Doc, schemaName: string, event: unknown): string[] {
  const schema = { components: doc["components"], $ref: `#/components/schemas/${schemaName}` };
  return check(asyncapiAjv.compile(schema), event);
}

/** Errors of an event against a named schema of contracts/asyncapi.yaml, e.g. "TradeExecutedEvent". */
export const eventErrors = (schemaName: string, event: unknown): string[] => eventErrorsIn(asyncapi, schemaName, event);

/** Errors of a request body against the requestBody schema of an OpenAPI operation; empty means valid. */
export function requestErrorsIn(doc: Doc, path: string, method: string, body: unknown): string[] {
  const schema = doc["paths"][path]?.[method.toLowerCase()]?.requestBody?.content?.["application/json"]?.schema;
  if (schema === undefined) return [`${method} ${path} has no request body schema in the contract`];
  return check(openapiAjv.compile({ components: doc["components"], ...schema }), body);
}

/** Errors of a value against a named schema in the components of an OpenAPI document. */
export function schemaErrorsIn(doc: Doc, schemaName: string, value: unknown): string[] {
  return check(openapiAjv.compile({ components: doc["components"], $ref: `#/components/schemas/${schemaName}` }), value);
}

/** The statuses an OpenAPI operation documents. */
export const documentedStatuses = (doc: Doc, path: string, method: string): number[] =>
  Object.keys(doc["paths"][path][method.toLowerCase()].responses as Record<string, unknown>).map(Number);
