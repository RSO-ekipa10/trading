import { Ajv } from "ajv";
import type { SchemaObject } from "ajv";
import addFormats from "ajv-formats";
import Fastify from "fastify";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import { v7 as uuidv7 } from "uuid";
import { frameworkErrorHandler, noStoreForApi, registerProblemHandlers } from "./problems.js";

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

/** Letters, digits and a few separators: a client cannot smuggle anything odd into the log or a header. */
export const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The longest path parameter the router takes, measured on the raw URL. Fastify's default of 100 is more than an id
 * (a UUID has 36 characters) needs, and a longer value gets the 414 problem of frameworkErrorHandler.
 */
const MAX_PARAM_LENGTH = 512;

/** Fastify's own validator options, except that every error is reported and unknown fields are left for the schema to refuse. */
const VALIDATOR_OPTIONS = { allErrors: true, removeAdditional: false, useDefaults: true, allowUnionTypes: true };

/**
 * What every application of this service shares: request ids, correlation ids, strict body validation, problem details, the
 * no-store header of the API and the list of registered routes. The routes of each port are added by its own builder.
 */
export function createBaseApp(options: { logger: PinoLogger; bodyLimit: number }): FastifyInstance {
  const logger: FastifyBaseLogger = options.logger;
  const app: FastifyInstance = Fastify({
    loggerInstance: logger,
    genReqId: () => uuidv7(),
    exposeHeadRoutes: false,
    bodyLimit: options.bodyLimit,
    routerOptions: { maxParamLength: MAX_PARAM_LENGTH },
    frameworkErrors: frameworkErrorHandler,
  });

  // A body is checked strictly: a string where the contract says integer is a 400, not a silent conversion. The
  // querystring, the path and the headers arrive as text and keep the coercion (?limit=25).
  const strict = new Ajv({ ...VALIDATOR_OPTIONS, coerceTypes: false });
  const coercing = new Ajv({ ...VALIDATOR_OPTIONS, coerceTypes: "array" });
  addFormats.default(strict);
  addFormats.default(coercing);
  app.setValidatorCompiler(({ schema, httpPart }) => (httpPart === "body" ? strict : coercing).compile(schema as SchemaObject));

  // Clients such as curl send Content-Type: application/json with no body at all: that is "no body", not a 400. The
  // default parser stays for everything else (it refuses prototype poisoning and malformed JSON), and a route whose
  // schema needs a body still answers 400 for an empty one.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    // parseAs "string" always gives text; the Buffer branch only satisfies the type.
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text === "") {
      done(null, undefined);
      return;
    }
    // The default parser answers through `done`; the type also allows a promise, which is never returned here.
    void parseJson(request, text, done);
  });

  const registeredRoutes: RegisteredRoute[] = [];
  app.decorate("registeredRoutes", registeredRoutes);
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) registeredRoutes.push({ method, url: route.url });
  });

  // INF-02: every /v1/ answer carries Cache-Control: private, no-store (see noStoreForApi).
  app.addHook("onSend", (request, reply, payload, done) => {
    noStoreForApi(request, reply);
    done(null, payload);
  });

  app.decorateRequest("service", null);
  app.decorateRequest("correlationId", "");

  // The caller's X-Correlation-Id is kept when it is well formed, otherwise a new one is made; it is sent back and
  // bound to the request's log.
  app.addHook("onRequest", (request, reply, done) => {
    const offered = request.headers["x-correlation-id"];
    request.correlationId = typeof offered === "string" && CORRELATION_ID.test(offered) ? offered : uuidv7();
    reply.header("x-correlation-id", request.correlationId);
    request.log = reply.log = request.log.child({ correlationId: request.correlationId });
    done();
  });

  registerProblemHandlers(app);
  return app;
}
