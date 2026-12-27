import { Ajv } from "ajv";
import type { SchemaObject } from "ajv";
import addFormats from "ajv-formats";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest, FastifyServerOptions } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { v7 as uuidv7 } from "uuid";
import type { Actor } from "../usecases/ports.js";
import { requireMember } from "./auth.js";
import { frameworkErrorHandler, noStoreForApi, registerProblemHandlers } from "./problems.js";
import type { UnavailableCheck } from "./problems.js";

export interface RegisteredRoute {
  method: string;
  url: string;
}

declare module "fastify" {
  interface FastifyInstance {
    /** Every route registered on the application. */
    registeredRoutes: RegisteredRoute[];
  }
}

/** What records the request metrics of an application; src/adapters/metrics/metrics.ts is one. */
export interface RequestMetrics {
  attach(app: FastifyInstance): void;
}

/** What traces the requests of an application; src/adapters/tracing/tracing.ts is one. */
export interface RequestTracing {
  fastifyOptions: Pick<FastifyServerOptions, "childLoggerFactory" | "logController">;
  attach(app: FastifyInstance): void;
}

/** A client-chosen correlation id ends up in logs and headers, so it may only use plain characters. */
const CORRELATION_ID_FORMAT = /^[A-Za-z0-9._:-]{1,128}$/;

/** The caller's correlation id when it is well formed, else a new one. Both transports keep to this. */
export function correlationIdFor(given: unknown): string {
  return typeof given === "string" && CORRELATION_ID_FORMAT.test(given) ? given : uuidv7();
}

/**
 * Longest path parameter the router takes, counted on the raw URL. Fastify allows 100; an id needs 36 (a UUID), and
 * anything beyond this limit gets the 414 problem of frameworkErrorHandler.
 */
const MAX_PARAM_LENGTH = 512;

/** Same as Fastify's built-in validator, except that all errors are listed and unknown members are left to the schema. */
const AJV_OPTIONS = { allErrors: true, removeAdditional: false, useDefaults: true, allowUnionTypes: true };

function newAjv(coerceTypes: false | "array"): Ajv {
  const ajv = new Ajv({ ...AJV_OPTIONS, coerceTypes });
  addFormats.default(ajv);
  return ajv;
}

/**
 * Bodies are checked without coercion, so a string where the contract says integer is a 400 and is not converted.
 * Everything else (query string, path, headers) arrives as text and is coerced, as in ?limit=25.
 */
function useStrictBodies(app: FastifyInstance): void {
  const forBody = newAjv(false);
  const forText = newAjv("array");
  app.setValidatorCompiler(({ schema, httpPart }) => (httpPart === "body" ? forBody : forText).compile(schema as SchemaObject));
}

/**
 * curl and some HTTP clients send Content-Type: application/json with nothing in the body. That counts as no body and
 * not as a 400; a route whose schema requires a body still refuses it. Every other body goes to Fastify's own parser,
 * which rejects malformed JSON and prototype poisoning.
 */
function acceptEmptyJson(app: FastifyInstance): void {
  const defaultParser = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    // With parseAs "string" the body is text already; the Buffer branch is only there for the type.
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text.length === 0) return done(null, undefined);
    // The parser reports through `done`; its signature also allows a promise, which this one never returns.
    void defaultParser(request, text, done);
  });
}

function recordRoutes(app: FastifyInstance): void {
  const routes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", routes);
  app.addHook("onRoute", ({ method, url }) => {
    for (const name of [method].flat()) routes.push({ method: name, url });
  });
}

/** Gives every request its correlation id, from X-Correlation-Id if it can; it is echoed and logged. */
function correlateRequests(app: FastifyInstance): void {
  app.decorateRequest("correlationId", "");
  app.addHook("onRequest", (request, reply, done) => {
    const id = correlationIdFor(request.headers["x-correlation-id"]);
    request.correlationId = id;
    reply.header("x-correlation-id", id);
    request.log = reply.log = request.log.child({ correlationId: id });
    done();
  });
}

/** The Idempotency-Key header as sent; each use case says what form it must have or what it has to equal. */
export function idempotencyKeyOf(request: FastifyRequest): string | undefined {
  const value = request.headers["idempotency-key"];
  return typeof value === "string" ? value : undefined;
}

/**
 * The caller of a use case, with the ids that tie the events it writes to this request. Tenant and role come from the
 * token alone: a platform admin, or a token without a tenant or a trading role, is refused here with 403.
 */
export function actorOf(request: FastifyRequest): Actor {
  return { ...requireMember(request), correlationId: request.correlationId, causationId: request.id };
}

/**
 * The base of both applications: request ids, correlation ids, strict body validation, problem details, the no-store
 * header of the API, the request metrics and traces when given and the route list. Each port adds its own routes and hooks.
 */
export function createBaseApp(options: {
  logger: PinoLogger;
  bodyLimit: number;
  isUnavailable: UnavailableCheck;
  metrics?: RequestMetrics | undefined;
  tracing?: RequestTracing | undefined;
}): FastifyInstance {
  const logger: FastifyBaseLogger = options.logger;
  const app: FastifyInstance = Fastify({
    ...options.tracing?.fastifyOptions,
    loggerInstance: logger,
    genReqId: () => uuidv7(),
    exposeHeadRoutes: false,
    bodyLimit: options.bodyLimit,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    frameworkErrors: frameworkErrorHandler,
  });

  useStrictBodies(app);
  acceptEmptyJson(app);
  recordRoutes(app);
  app.decorateRequest("auth", null);
  app.decorateRequest("service", null);
  // Before every other hook: what they do belongs to the trace too.
  options.tracing?.attach(app);
  correlateRequests(app);
  options.metrics?.attach(app);

  // Every /v1 answer says Cache-Control: private, no-store.
  app.addHook("onSend", (request, reply, payload, done) => {
    noStoreForApi(request, reply);
    done(null, payload);
  });

  registerProblemHandlers(app, options.isUnavailable);
  return app;
}
