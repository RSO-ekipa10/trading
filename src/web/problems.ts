import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Unavailable, UseCaseError } from "../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../usecases/errors.js";

// RFC 9457 problem details (GP-6.14). Errors become HTTP answers here and nowhere else (GP-6.28).
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** The API paths: what the gateway routes and what carries tenant data. The health probes are outside it. */
const API_PATH = /^\/v1(?:[/?]|$)/;

/**
 * INF-02: no cache, shared or private, keeps an answer that may hold a tenant's data. Every /v1/ answer carries
 * this header, problem details and the 404 of an unknown path included; the health probes carry none.
 */
export function noStoreForApi(request: FastifyRequest, reply: FastifyReply): void {
  if (API_PATH.test(request.url)) reply.header("cache-control", "private, no-store");
}

/** An error that already is an HTTP answer: a failed probe, a refused caller, a missing route. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** Members that every problem has; a detail of the same name never replaces one of them. */
const FIXED_MEMBERS = ["type", "title", "status", "detail", "instance", "code", "errors"];

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  /** What is wrong with each field of an invalid request. */
  errors?: FieldError[];
  /** Extension members (RFC 9457) taken from the details of a use-case error. */
  [extension: string]: unknown;
}

const STATUS_OF_KIND: Record<UseCaseErrorKind, number> = {
  validation: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  unavailable: 503,
};

/** Dates become ISO text, so an extension member reads like the same field of a normal answer. */
function jsonSafe(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, jsonSafe(member)]));
  return value;
}

function problem(request: FastifyRequest, status: number, code: string, detail: string, extras: { errors?: readonly FieldError[]; details?: Readonly<Record<string, unknown>> } = {}): Problem {
  const members = Object.entries(extras.details ?? {}).filter(([name]) => !FIXED_MEMBERS.includes(name));
  return {
    ...Object.fromEntries(members.map(([name, value]) => [name, jsonSafe(value)])),
    type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    instance: request.url.split("?")[0] ?? request.url,
    code,
    ...(extras.errors && extras.errors.length > 0 ? { errors: [...extras.errors] } : {}),
  };
}

function send(reply: FastifyReply, body: Problem, headers: Record<string, string> = {}): FastifyReply {
  return reply.code(body.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(body);
}

/** The fields of a failed schema validation, each named by the path the caller sent. */
function fieldErrors(error: FastifyError): FieldError[] {
  return (error.validation ?? []).map((issue) => {
    const params = issue.params as { missingProperty?: string; additionalProperty?: string };
    const path = issue.instancePath.replace(/^\//, "").replaceAll("/", ".");
    const field = [path, params.missingProperty ?? params.additionalProperty].filter(Boolean).join(".");
    return { field: field || error.validationContext || "request", message: issue.message ?? "is invalid" };
  });
}

/**
 * Errors that Fastify raises before any route matches (a path parameter over the limit, a malformed URL) are problem
 * details as well, with fixed texts: Fastify's own message repeats the whole URL.
 */
export function frameworkErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  // The hooks of the application do not run for these answers, so the header is set here.
  noStoreForApi(request, reply);
  const status = typeof error.statusCode === "number" ? error.statusCode : 500;
  if (status === 414) {
    send(reply, problem(request, 414, "uri_too_long", "A path parameter is too long"));
  } else if (status >= 400 && status < 500) {
    send(reply, problem(request, status, "bad_request", "The request URL is invalid"));
  } else {
    send(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  }
}

export function registerProblemHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => send(reply, problem(request, 404, "not_found", "No such resource")));

  app.setErrorHandler((error: FastifyError | HttpError | UseCaseError, request, reply) => {
    if (error instanceof HttpError) {
      return send(reply, problem(request, error.status, error.code, error.message), error.headers);
    }
    if (error instanceof UseCaseError) {
      const answer = problem(request, STATUS_OF_KIND[error.kind], error.code, error.message, { errors: error.fields, details: error.details });
      // Every 503 says when to come back.
      return send(reply, answer, error instanceof Unavailable ? { "retry-after": String(error.retryAfterSeconds) } : {});
    }
    if ("validation" in error && error.validation) {
      const fields = fieldErrors(error);
      const detail = `The request is invalid: ${fields.map((issue) => `${issue.field} ${issue.message}`).join("; ")}`;
      return send(reply, problem(request, 400, "validation_failed", detail, { errors: fields }));
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status >= 400 && status < 500) {
      return send(reply, problem(request, status, "bad_request", error.message));
    }
    request.log.error({ err: error }, "Unhandled error");
    return send(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  });
}
