import { STATUS_CODES } from "node:http";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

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

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance: string;
  code: string;
}

function problem(request: FastifyRequest, status: number, code: string, detail: string): Problem {
  return {
    type: `urn:chance:problem:${code.replaceAll("_", "-")}`,
    title: STATUS_CODES[status] ?? "Error",
    status,
    detail,
    instance: request.url.split("?")[0] ?? request.url,
    code,
  };
}

function send(reply: FastifyReply, body: Problem, headers: Record<string, string> = {}): FastifyReply {
  return reply.code(body.status).headers(headers).type(PROBLEM_CONTENT_TYPE).send(body);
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

  app.setErrorHandler((error: FastifyError | HttpError, request, reply) => {
    if (error instanceof HttpError) {
      return send(reply, problem(request, error.status, error.code, error.message), error.headers);
    }
    const status = typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status >= 400 && status < 500) {
      return send(reply, problem(request, status, "bad_request", error.message));
    }
    request.log.error({ err: error }, "Unhandled error");
    return send(reply, problem(request, 500, "internal_error", "The service failed to handle the request"));
  });
}
