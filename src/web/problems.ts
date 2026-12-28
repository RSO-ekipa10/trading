import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { OrdersPaused, TooManyTrades, Unavailable, UseCaseError } from "../usecases/errors.js";
import type { FieldError, UseCaseErrorKind } from "../usecases/errors.js";

// Problem details per RFC 9457. This module is the only place where an error turns into an HTTP answer.
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

/** What the gateway routes and what carries tenant data: everything under /v1. The health probes stay outside. */
const API_ROUTES = /^\/v1(?:[/?]|$)/;

/**
 * Nothing, shared or private, may cache an answer that can hold a tenant's data. Each /v1 answer gets the
 * header, problem details and the 404 of an unknown path among them; the health probes get none.
 */
export function noStoreForApi(request: FastifyRequest, reply: FastifyReply): void {
  if (!API_ROUTES.test(request.url)) return;
  reply.header("cache-control", "private, no-store");
}

/** An error that already is an HTTP answer: a failed probe, a refused caller, a missing route. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
  /** What is wrong with each field of an invalid request. */
  errors?: FieldError[];
  /** Extension members (RFC 9457) copied from the details of a use-case error. */
  [extension: string]: unknown;
}

/** What a problem is made from. */
interface ProblemSpec {
  status: number;
  code: string;
  detail: string;
  fields?: readonly FieldError[];
  details?: Readonly<Record<string, unknown>>;
}

/** A problem and the headers that go with it. */
interface Answer {
  body: Problem;
  headers: Record<string, string>;
}

const STATUS_FOR_KIND: Record<UseCaseErrorKind, number> = {
  validation: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  unprocessable: 422,
  too_many: 429,
  unavailable: 503,
};

/** Members of every problem. A detail that happens to share a name must not overwrite one of them. */
const RESERVED = new Set(["type", "title", "status", "detail", "instance", "code", "errors"]);

export const INTERNAL_ERROR = { status: 500, code: "internal_error", detail: "The service failed to handle the request" } satisfies ProblemSpec;

/** Tells the errors of a store that is out of reach or too busy from those of the service itself. */
export type UnavailableCheck = (error: unknown) => boolean;

/**
 * The answer while the database is away. Whether the request took effect is not known: the answer to a commit may be
 * what got lost. So it never says that nothing happened, and the caller repeats the request with the same key or id.
 */
export const DATABASE_UNAVAILABLE = {
  status: 503,
  code: "database_unavailable",
  detail: "The service's database is out of reach or too busy; try again shortly",
} satisfies ProblemSpec;
export const DATABASE_RETRY_AFTER_SECONDS = "5";

/** Dates become ISO text, so an extension member reads like the same field of a regular answer. */
function toJson(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJson);
  if (value === null || typeof value !== "object") return value;
  const copy: Record<string, unknown> = {};
  for (const [key, member] of Object.entries(value)) copy[key] = toJson(member);
  return copy;
}

function buildProblem(request: FastifyRequest, spec: ProblemSpec): Problem {
  // Extension members go first, so the fixed ones always have the last word and keep their place.
  const extensions: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(spec.details ?? {})) {
    if (!RESERVED.has(name)) extensions[name] = toJson(member);
  }
  return {
    ...extensions,
    type: `urn:chance:problem:${spec.code.replaceAll("_", "-")}`,
    title: STATUS_CODES[spec.status] ?? "Error",
    status: spec.status,
    detail: spec.detail,
    instance: request.url.split("?")[0] ?? request.url,
    code: spec.code,
    ...(spec.fields && spec.fields.length > 0 ? { errors: [...spec.fields] } : {}),
  };
}

function respond(reply: FastifyReply, { body, headers }: Answer): FastifyReply {
  return reply.code(body.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(body);
}

function answerWith(request: FastifyRequest, spec: ProblemSpec, headers: Record<string, string> = {}): Answer {
  return { body: buildProblem(request, spec), headers };
}

/** The fields that failed schema validation, each named by the path the caller sent. */
function invalidFields(error: FastifyError): FieldError[] {
  return (error.validation ?? []).map((issue) => {
    const params = issue.params as { missingProperty?: string; additionalProperty?: string };
    const where = issue.instancePath.replace(/^\//, "").replaceAll("/", ".");
    const name = [where, params.missingProperty ?? params.additionalProperty].filter(Boolean).join(".");
    return { field: name || error.validationContext || "request", message: issue.message ?? "is invalid" };
  });
}

function frameworkSpec(status: number): ProblemSpec {
  if (status === 414) return { status, code: "uri_too_long", detail: "A path parameter is too long" };
  if (status >= 400 && status < 500) return { status, code: "bad_request", detail: "The request URL is invalid" };
  return INTERNAL_ERROR;
}

/**
 * Fastify raises some errors before any route matches (a path parameter over the limit, a malformed URL). They become
 * problem details too, with fixed texts, because Fastify's own message repeats the whole URL.
 */
export function frameworkErrorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  // The application's hooks are skipped for these answers, so the header is added here.
  noStoreForApi(request, reply);
  const spec = frameworkSpec(typeof error.statusCode === "number" ? error.statusCode : 500);
  respond(reply, answerWith(request, spec));
  // No hook runs for this answer, so the metrics are told here.
  request.server.recordFrameworkError?.(request, reply);
}

const paused = new WeakSet<FastifyRequest>();

/** Whether the request was refused because somebody paused trading: a 503 for the caller, and no failure of the service. */
export const refusedByPause = (request: FastifyRequest): boolean => paused.has(request);

function answerFor(error: FastifyError | HttpError | UseCaseError, request: FastifyRequest, isUnavailable: UnavailableCheck): Answer {
  if (error instanceof HttpError) {
    return answerWith(request, { status: error.status, code: error.code, detail: error.message }, error.headers);
  }

  if (error instanceof UseCaseError) {
    if (error instanceof OrdersPaused) paused.add(request);
    const spec = { status: STATUS_FOR_KIND[error.kind], code: error.code, detail: error.message, fields: error.fields, details: error.details };
    // A 429 and a 503 always say when to come back.
    const headers: Record<string, string> = error instanceof Unavailable || error instanceof TooManyTrades ? { "retry-after": String(error.retryAfterSeconds) } : {};
    return answerWith(request, spec, headers);
  }

  if ("validation" in error && error.validation) {
    const fields = invalidFields(error);
    const summary = fields.map((issue) => `${issue.field} ${issue.message}`).join("; ");
    return answerWith(request, { status: 400, code: "validation_failed", detail: `The request is invalid: ${summary}`, fields });
  }

  const status = typeof error.statusCode === "number" ? error.statusCode : 500;
  if (status >= 400 && status < 500) {
    return answerWith(request, { status, code: "bad_request", detail: error.message });
  }
  if (isUnavailable(error)) {
    request.log.warn({ err: error }, "The database cannot be used right now");
    return answerWith(request, DATABASE_UNAVAILABLE, { "retry-after": DATABASE_RETRY_AFTER_SECONDS });
  }
  request.log.error({ err: error }, "Unhandled error");
  return answerWith(request, INTERNAL_ERROR);
}

export function registerProblemHandlers(app: FastifyInstance, isUnavailable: UnavailableCheck): void {
  app.setNotFoundHandler((request, reply) => respond(reply, answerWith(request, { status: 404, code: "not_found", detail: "No such resource" })));
  app.setErrorHandler((error: FastifyError | HttpError | UseCaseError, request, reply) => respond(reply, answerFor(error, request, isUnavailable)));
}
