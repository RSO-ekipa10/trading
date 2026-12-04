import type { FastifyInstance } from "fastify";
import type { Logger as PinoLogger } from "pino";
import type { InternalUseCases } from "../usecases/use-cases.js";
import { createBaseApp } from "./context.js";
import { registerInternalRoutes } from "./routes/internal.js";
import { authenticateService, requireClient } from "./service-auth.js";
import type { ServiceAuthOptions } from "./service-auth.js";

/** What the internal application is built from. */
export interface InternalWebDeps {
  logger: PinoLogger;
  auth: ServiceAuthOptions;
  useCases: InternalUseCases;
}

/** The bodies are small JSON documents. */
const BODY_LIMIT_BYTES = 64 * 1024;

/**
 * The application of the internal port (8081, or 8091 in a local run) for markets and payments. It has no health
 * routes, since the probes ask the public port, and the gateway does not route to it.
 */
export function buildInternalApp({ logger, auth, useCases }: InternalWebDeps): FastifyInstance {
  const app = createBaseApp({ logger, bodyLimit: BODY_LIMIT_BYTES });
  registerInternalRoutes(app, useCases, { authenticate: authenticateService(auth), requireClient });
  return app;
}
